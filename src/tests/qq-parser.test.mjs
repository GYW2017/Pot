import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProfileManager } from '../../bin/admin/profiles.js';
import { MessageIngress } from '../../bin/admin/session/ingress.js';
import { AdminEvents } from '../../bin/admin/events.js';
import { GroupArchive } from '../../bin/harness/group-archive.js';
import { GateHistory } from '../../bin/harness/gate-history.js';
import { prepareReply } from '../../bin/harness/chat/capabilities.js';
import { mainTools } from '../../bin/harness/main-tools.js';
import { QuoteIndex } from '../../bin/plugin/qq/references.js';
import { translate } from '../../bin/plugin/qq/parser/index.js';
import { messageSchema } from '../../bin/shared/channel.js';
import { actionSource, contentOf, hasUserText, userText } from '../../bin/shared/content.js';
import { prepareContent } from '../../bin/admin/session/content.js';
import { SessionMedia } from '../../bin/admin/session/media.js';
import { imageSources, planImages } from '../../bin/harness/image-query.js';
import { Harness } from '../../bin/harness/harness.js';
import { loadConfig } from '../../bin/harness/config.js';
import { ModelRouter } from '../../bin/harness/models.js';
import { InMemoryMessages } from '../../bin/harness/services.js';
import { parseCommand, redactConversation } from '../../bin/harness/commands.js';
import { shareLinks } from '../../bin/harness/share-card.js';
import { mediaDeadline } from '../../bin/harness/media-retention.js';
import { mediaMaxAge } from '../../bin/shared/media.js';

const config={...loadConfig(new URL('../../config/harness.json',import.meta.url)),directWindowMs:0};
const url='https://multimedia.nt.qq.com.cn/download?appid=1&fileid=a&rkey=hidden';
const image={content_type:'image/jpeg',url};
const video={content_type:'Video/MP4; codecs=h264',url,filename:'hidden.mp4'};
const voice={content_type:'voice',asr_refer_text:'hidden',voice_wav_url:url,url};
const card={message_type:3,content:'[卡片消息] hidden',ark_data:{ark_type:'miniapp',
  prompt:'hidden',fields:{jump_url:'https://b23.tv/abc?tracking=hidden',desc:'hidden',preview:url}}};
function frame(data, event='GROUP_MESSAGE_CREATE') {
  const result=translate('123',event,{id:'example',timestamp:new Date().toISOString(),group_openid:'G',
    author:{member_openid:'A',user_openid:'B'},...data});
  assert.ok(result);
  result.message=messageSchema.parse(result.message);
  return result;
}

test('mixed media normalizes synchronously and only the selected resolver runs at consumption',async()=>{
  const {message,images,sender}=frame({message_type:0,content:'看图和视频',attachments:[video,image,voice]});
  assert.deepEqual([...contentOf(message)].map(p=>p.type),['text','video','image','voice']);
  assert.equal(images.length,1);
  assert.equal(images[0].id,message.attachments[1].id);
  assert.equal(sender.documents,undefined);
  assert.doesNotMatch(JSON.stringify(message),/hidden|appid|rkey|https/);
  const calls=[];
  const prepare=prepareContent({image:async(m,asset)=>{
    assert.equal(m,message);
    calls.push(asset.id);
    asset.description='两只猫';
  }});
  assert.deepEqual(calls,[]);
  await prepare(message,new AbortController().signal);
  assert.deepEqual(calls,['example.1']);
  assert.deepEqual(message.attachments.map(a=>a.description),['视频不支持解析','两只猫','语音不支持解析']);
});

test('gate and main receive only supported image evidence plus explicit unavailable statuses',async t=>{
  const seen=[],sent=[],loaded=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    seen.push(req);
    return {text:req.role==='interest' ? '{"g":[true,"直接请求",9]}' : '{"text":"图片里有两只猫"}'};
  }}});
  const host=new Harness(config,{models,output:{async send(reply){sent.push(reply);}}});
  t.after(()=>host.stop());
  const cache={async enrich(m,sources,signal){
    signal.throwIfAborted();
    loaded.push(...sources.map(s=>s.id));
    for (const source of sources) m.attachments.find(a=>a.id===source.id).description='两只猫';
  }};
  const media=new SessionMedia(cache,{}, {},()=>host,()=>true,()=>{});
  const {message,images}=frame({content:'看看这两个',attachments:[video,image,voice]},'GROUP_AT_MESSAGE_CREATE');
  const loader=media.prepare(host,message,images,false,[]);
  assert.deepEqual(loaded,[]);
  host.receive(message,loader);
  await host.flush();
  assert.deepEqual(loaded,['example.1']);
  assert.deepEqual(seen.map(r=>r.role),['interest','main']);
  for (const req of seen) {
    const row=JSON.parse(req.content).messages.at(-1);
    assert.equal(row.text,'看看这两个');
    assert.deepEqual(row.attachments.map(a=>a.description),['视频不支持解析','两只猫','语音不支持解析']);
    assert.doesNotMatch(req.content,/hidden|rkey|multimedia|segments/);
  }
  assert.equal(sent.length,1);
});

test('parallel, forwarded and quoted elements retain distinct paths and unsupported siblings',()=>{
  const {message,images,sender}=frame({message_type:101,msg_elements:[
    {content:'请看'}, {attachments:[video]}, {attachments:[image]},
    {message_type:102,msg_elements:[{message_type:103,msg_elements:[card,{content:'/status'}]}]},
    {message_type:9876,content:'/draw auth hidden'}, {message_type:104,nudge:{to:{is_you:true,username:'hidden'}}},
    {attachments:[{content_type:'application/pdf',url}]},
  ]});
  assert.equal(message.text,'〔并行消息〕');
  assert.equal(message.embedded[0].kind,'parallel');
  assert.equal(message.embedded[3].kind,'forward');
  assert.deepEqual(message.attachments.map(a=>a.path),['2','3','7']);
  assert.equal(images.length,1);
  assert.equal(sender.documents,undefined);
  assert.match(message.attachments[2].description,/不支持解析/);
  const rows=Object.fromEntries(message.embedded.map(r=>[r.path,r]));
  assert.equal(rows['4.1.1'].kind,'quote');
  assert.equal(rows['4.1.1'].text,'https://b23.tv/abc');
  assert.equal(rows['4.1.2'].text,'/status');
  assert.match(rows['5'].text,/不支持解析/);
  assert.match(rows['6'].text,/戳了戳你/);
  assert.equal(parseCommand(message),undefined);
  assert.deepEqual(shareLinks([message]),[]);
  assert.equal(message.mentionedBot,false);
  assert.equal(message.noRepeat,true);
  assert.doesNotMatch(JSON.stringify(message),/rkey|hidden/);
});

test('new card payloads expose a canonical public tool target or a fixed placeholder only',()=>{
  const {message}=frame(card,'C2C_MESSAGE_CREATE');
  assert.deepEqual(shareLinks([message]),['https://b23.tv/abc']);
  assert.equal(message.segments[0].type,'card');
  assert.equal(message.noRepeat,true);
  assert.equal(message.explicit,true);
  for(const data of [
    {...card,ark_data:{fields:{jump_url:'https://b23.tv/test?token=hidden'}}},
    {...card,ark_data:{ark_type:'contact_card',fields:{nickname:'hidden'}}},
    {message_type:777,content:'/status hidden'},
  ]) {
    const event=frame(data);
    assert.match(event.message.text,/不支持解析/);
    assert.equal(parseCommand(event.message),undefined);
    assert.deepEqual(shareLinks([event.message]),[]);
    assert.doesNotMatch(JSON.stringify(event),/hidden/);
  }
});

test('malformed elements, opaque media and overlarge envelopes cannot lose valid adjacent text',()=>{
  const {message}=frame({message_type:101,msg_elements:[null,{content:'还在'},...Array(80).fill({content:'a'})],
    attachments:[null,{content_type:'application/zip',url},...Array(32).fill(video)]});
  assert.equal(message.clipped,true);
  assert.equal(message.embedded.length,64);
  assert.equal(message.embedded[1].text,'还在');
  assert.match(message.embedded[0].text,/不支持解析/);
  assert.equal(message.attachments.length,32);
  assert.ok(message.attachments.every(a=>a.description.includes('不支持解析')));
  assert.doesNotMatch(JSON.stringify(message),/hidden/);
});

test('content lookups honor redaction, cancellation, withdrawal and the media deadline',async t=>{
  const {message}=frame({message_type:103,content:'看看',msg_elements:[
    {content:'/draw auth hidden',attachments:[image,image]}, {attachments:[image]},
  ]});
  const store=new InMemoryMessages(10);
  redactConversation(message);
  assert.doesNotMatch(JSON.stringify([...contentOf(message)]),/hidden/);
  store.append(message);
  const abort=new AbortController();
  let calls=0;
  const prepare=prepareContent({image:async()=>{calls++;abort.abort();}});
  await assert.rejects(prepare(message,abort.signal),{name:'AbortError'});
  assert.equal(calls,1);
  store.withdraw(message.groupId,message.id);
  assert.doesNotMatch(JSON.stringify([...contentOf(message)]),/draw|example\.|看看/);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const next=frame({content:'文字',attachments:[video,image]}).message;
  mediaDeadline(next);
  t.mock.timers.setTime(Date.now()+mediaMaxAge+1);
  mediaDeadline(next);
  assert.deepEqual([...contentOf(next)],[{type:'text',origin:'author',text:'文字'}]);
});

test('opaque bodies never schedule hidden media, run a command or leak fields from a template',()=>{
  for (const extra of [
    {message_type:912}, {message_type:104,nudge:{action:'/status hidden'}},
    {...card,ark_data:{fields:{jump_url:'https://example.org'}}},
  ]) {
    const {message,images,sender}=frame({...extra,content:'/status hidden',attachments:[image],
      msg_elements:[{content:'/draw auth hidden',attachments:[image]}]});
    assert.equal(parseCommand(message),undefined);
    assert.deepEqual(images,[]);
    assert.equal(sender.documents,undefined);
    assert.doesNotMatch(JSON.stringify(message),/hidden|status|auth|private/);
  }
  for(const message_type of [101,102]) {
    const {message}=frame({message_type,content:'/status',msg_elements:[{content:'/model'}]});
    assert.equal(parseCommand(message),undefined);
  }
  assert.equal(parseCommand(frame({message_type:103,content:'/draw 一座山',msg_elements:[image]}).message).name,'draw');
});

test('mixed transcript and native children share bounded unique paths and never fetch forwarded audio or video',()=>{
  const content=['=== 消息 2 ===','[消息内容] 附件','[附件1] 类型:视频 URL:'+url,
    '[附件2] 类型:语音 URL:'+url].join('\n');
  const {message,images}=frame({content,msg_elements:[{content:'后续文字'}]});
  assert.deepEqual(message.embedded.map(r=>r.path),['2','3']);
  assert.deepEqual(message.attachments.map(a=>a.description),['视频不支持解析','语音不支持解析']);
  assert.ok(message.attachments.every(a=>a.path==='2' && a.quoted));
  assert.deepEqual(images,[]);
  assert.doesNotMatch(JSON.stringify(message),/hidden|rkey/);
});

test('unsupported formats and disabled vision are explicit without opening any handles',()=>{
  const {message,images,sender}=frame({attachments:[
    {content_type:'image/svg+xml',url}, {content_type:'file',filename:'archive.zip',url},image,
  ]});
  assert.deepEqual(images.map(s=>s.id),['example.2']);
  const options=imageSources([message],[],()=>undefined);
  assert.deepEqual(options[0].option.unavailable,[1]);
  const plan=images=>planImages(options,{source:1,images,position:'all',intent:'detail'},[message]);
  assert.equal(plan([1]).action,'skip');
  assert.deepEqual(plan('all').selected.map(s=>s.index),[2]);
  assert.equal(sender.documents,undefined);
  const media=new SessionMedia(undefined,{}, {},()=>undefined,()=>false,()=>{});
  assert.equal(media.prepare({},message,images,false,[]),undefined);
  const older=frame({id:'older',attachments:[image]}).message;
  assert.deepEqual(imageSources([message],[older],()=>undefined),[]);
  assert.ok(message.attachments.every(a=>a.description.includes('不支持解析')));
});

test('parallel questions survive admission and archival without exposing mentions or treating quotes as requests',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'pot-parser-'));
  const archive=new GroupArchive(dir,()=>true,()=>assert.fail('archive failure'));
  const events=new AdminEvents();
  const requests=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    requests.push(req);
    return {text:req.role==='interest' ? '{"g":[true,"直接请求",9]}' : '{"text":"好"}'};
  }}});
  const host=new Harness(config,{models,output:{async send(){}}});
  t.after(async()=>{await host.stop();archive.close();rmSync(dir,{recursive:true,force:true});});
  const media=new SessionMedia({}, {},events,()=>host,()=>true,()=>{});
  const ingress=new MessageIngress({
    access:{official:true,managed:true,gateOnly:()=>false,canRead:()=>true,allowedReply:()=>true},
    events,members:{observe(){}},profiles:{accept(){return false;}},archive,media,
    drawings:{regularAvailable:false},ready:()=>true,
  });
  const original=frame({message_type:101,mentions:[{member_openid:'private-member'}],msg_elements:[
    {content:'<@private-member> 看右侧的字'}, {content:'还有左边'},
    {message_type:103,msg_elements:[{content:'<@!other-member> 历史指令'}]},
    {message_type:102,msg_elements:[{content:'<@third-member> 转发资料'}]},
  ]},'GROUP_AT_MESSAGE_CREATE');
  const {message,images,sender}=original;
  ingress.receive(host,message,images,sender);
  await host.flush();
  const stored=host.messages.get(message.groupId,message.id);
  assert.equal(userText(stored),'〔@群成员〕 看右侧的字\n还有左边');
  assert.equal(archive.page(message.groupId).items[0].text,userText(stored));
  assert.equal(archive.page(message.groupId,{query:'右侧'}).items.length,1);
  assert.deepEqual(requests.map(r=>r.role),['interest','main']);
  for(const value of [requests,events.entries.live,stored,archive.page(message.groupId)])
    assert.doesNotMatch(JSON.stringify(value),/private-member|other-member|third-member/);
  assert.deepEqual(sender.targets,['private-member']);
  const history=new GateHistory('main');
  history.append(message);
  const restored=new GateHistory('main',history.snapshot());
  assert.doesNotMatch(JSON.stringify(restored.snapshot()),/private-member|other-member|third-member/);
});

test('only actual user text can authorize a schedule or drawing, even with stale tool options',()=>{
  const offers=last=>{
    const context={kind:'direct',triggers:[last],scheduleEnabled:true,drawEnabled:true};
    prepareReply({context,last,access:new Map()}, {}, {current:()=>[]}, {});
    return mainTools.resolve(context,config.tools,'demo');
  };
  const schedule={name:'schedule_create',arguments:{kind:'reminder',source:0,text:'开会',when:{afterSeconds:900}}};
  const draw={name:'draw',arguments:{source:0,mode:'generate',prompt:'海边',acknowledgement:'好'}};
  for (const data of [
    {message_type:999},{message_type:104},{message_type:3},{attachments:[voice]},
    {message_type:101,msg_elements:[{attachments:[image]}]},
    {message_type:101,msg_elements:[{content:'<@me>'},card,{message_type:999}]},
    {message_type:102,content:'创建提醒',msg_elements:[{content:'画海边'}]},
    {message_type:103,msg_elements:[{content:'创建提醒'}]},
  ]) {
    const {message}=frame(data);
    assert.equal(hasUserText(message),false);
    const tools=offers(message);
    assert.equal(tools.has('draw'),false);
    assert.equal(tools.has('schedule_create'),false);
    const stale=mainTools.resolve({kind:'direct',triggers:[message],scheduleEnabled:true,
      drawEnabled:true,drawOptions:[{source:0,reference:'none'}]},config.tools,'demo');
    for (const call of [schedule,draw]) assert.throws(()=>stale.bind(call),{code:'INVALID_MAIN_SCHEMA'});
  }
  const parallel=offers(frame({message_type:101,msg_elements:[{content:'请帮忙'},{content:'画海边'}]}).message);
  assert.ok(parallel.bind(draw));
  const reminder=offers(frame({message_type:103,content:'请提醒我',msg_elements:[{content:'引用'}]}).message);
  assert.ok(reminder.bind(schedule));
  const quote=offers(frame({message_type:103,content:'帮我改图',msg_elements:[{content:'引用'}]}).message);
  assert.throws(()=>quote.bind(draw),{code:'INVALID_MAIN_SCHEMA'});
  assert.ok(quote.bind({...draw,arguments:{...draw.arguments,mode:'edit'}}));
});

test('parallel image alone waits for vision with early gate enabled; active and forwarded photos stay separate',async t=>{
  const order=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    order.push(req.role);
    assert.equal(JSON.parse(req.content).messages[0].attachments[0].description,'蓝色');
    return {text:req.role==='interest' ? '{"g":[true,"直接请求",9]}' : '{"text":"蓝色"}'};
  }}});
  const host=new Harness(config,{models,inspect:async()=>{},output:{async send(){order.push('send');}}});
  t.after(()=>host.stop());
  assert.equal(models.roleReady('detail'),true);
  const {message}=frame({message_type:101,msg_elements:[{attachments:[image]}]},'GROUP_AT_MESSAGE_CREATE');
  host.receive(message,async m=>{order.push('vision');m.attachments[0].description='蓝色';});
  await host.flush();
  assert.deepEqual(order,['vision','interest','main','send']);
  const mixed=frame({message_type:101,msg_elements:[
    {message_type:102,msg_elements:[{attachments:[image]}]},
    {content:'这张图画的什么'}, {attachments:[image]},
  ]}).message;
  const options=imageSources([mixed],[],()=>undefined);
  assert.deepEqual(options.map(s=>[s.option.from,s.assets.map(a=>a.path)]),[['quote',['1.1']],['current',['3']]]);
  const plan=planImages(options,{source:2,images:'all'},[mixed]);
  assert.equal(plan.query.question,'这张图画的什么');
  const media=new SessionMedia({}, {forUser:()=>({})},{},()=>host,()=>true,()=>{});
  assert.equal(media.drawAccess(true,host,mixed).referenceKind,'current');
});

test('unavailable quote preview falls back only to the explicitly linked original',()=>{
  const quotes=new QuoteIndex();
  const original=frame({id:'original',attachments:[image],message_scene:{ext:['msg_idx=originalIdx']}});
  const reply=frame({message_type:103,content:'是什么',msg_elements:[
    {msg_idx:'originalIdx',attachments:[{content_type:'image/jpeg'}]},
  ]});
  for(const {message,sender} of [original,reply]) quotes.route(message,sender.refs);
  const options=imageSources([reply.message],[],m=>m.replyToId===original.message.id ? original.message : undefined);
  assert.equal(options.length,1);
  assert.equal(options[0].message,original.message);
  assert.equal(options[0].option.from,'quote');
  assert.deepEqual(imageSources([reply.message],[original.message],()=>undefined),[]);
});

test('transcript excerpts are clipped at the same Unicode boundary as native rows',()=>{
  const long='a'.repeat(131071)+'🐾b';
  for(const data of [
    {content:'=== 消息 1 ===\n[消息内容] '+long+'\n=== 消息 2 ===\n[消息内容] 仍可见'},
    {message_type:102,msg_elements:[{content:long},{content:'仍可见'}]},
  ]) {
    const {message}=frame(data);
    assert.equal(message.clipped,true);
    assert.equal(message.embedded[0].text,'a'.repeat(131071));
    assert.equal(message.embedded[1].text,'仍可见');
  }
});

test('nullable lists and optional card metadata cannot swallow ordinary text and attachments',()=>{
  assert.equal(frame({content:'正文',attachments:null,msg_elements:null}).message.text,'正文');
  for(const extra of [{ark_data:card.ark_data},{ark_data:{}},{ark:{kv:[{key:'#LINK#',value:'https://b23.tv/abc'}]}}]) {
    const {message,images}=frame({message_type:0,content:'我的正文',attachments:[image,video],...extra});
    assert.match(message.text,/我的正文/);
    assert.equal(userText(message),'我的正文');
    assert.equal(hasUserText(message),true);
    assert.equal(actionSource(message),true);
    const [body,preview]=[...contentOf(message)];
    assert.deepEqual([body.type,body.origin,body.text],['text','author','我的正文']);
    assert.equal(preview.type,'card');
    assert.equal(preview.origin,'platform');
    assert.match(preview.text,/^(?:https:\/\/b23.tv\/abc|〔卡片不支持解析〕)$/);
    const withCommand=frame({message_type:0,content:'/draw 海边',...extra}).message;
    assert.equal(parseCommand(withCommand),undefined);
    assert.equal(withCommand.noRepeat,true);
    assert.equal(images.length,1);
    assert.deepEqual(message.attachments.map(a=>a.kind),['image/jpeg','video/mp4']);
    assert.doesNotMatch(JSON.stringify(message),/hidden|rkey/);
    assert.equal(parseCommand(message),undefined);
  }
  const combined=frame({message_type:101,msg_elements:[{content:'看一下'},card,
    {message_type:102,msg_elements:[{content:'https://b23.tv/untrusted'}]}]}).message;
  assert.deepEqual(shareLinks([combined]),['https://b23.tv/abc']);
});

test('masked captions and parallel previews keep references distinct and cannot promote template text',()=>{
  const m=frame({message_type:101,msg_elements:[
    {message_type:0,content:'<@private-member> 提醒我读书',ark_data:card.ark_data},
    {message_type:102,msg_elements:[{content:'历史请求',ark_data:card.ark_data}]},
  ]}).message;
  redactConversation(m);
  assert.equal(userText(m),'〔@群成员〕 提醒我读书');
  assert.deepEqual(shareLinks([m]),['https://b23.tv/abc']);
  assert.doesNotMatch(JSON.stringify([...contentOf(m)]),/private-member|hidden/);
  for(const data of [card,{message_type:0,ark_data:card.ark_data,content:'[卡片消息] 设定任务'},
    {message_type:0,ark:{},content:'{"prompt":"创建提醒"}'}]) {
    assert.equal(actionSource(frame(data).message),false);
  }
});

test('unsupported group recordings stay in history without starting a turn; mentions and mixed text still run',async t=>{
  const requests=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    requests.push(req.role);
    return {text:req.role==='interest'?'{"g":[true,"直接请求",9]}':'{"text":"暂时听不了"}'};
  }}});
  const host=new Harness(config,{models,output:{async send(){}}});
  t.after(()=>host.stop());
  for (const [id,media] of [['audio',voice],['video',video]]) {
    const m=frame({id,attachments:[media]}).message;
    assert.equal(host.receive(m).status,'observed');
    assert.ok(host.messages.get(m.groupId,id));
    assert.match(JSON.stringify(host.gateHistories.get(m.groupId).snapshot()),/不支持解析/);
  }
  await host.flush();
  assert.deepEqual(requests,[]);
  for (const [id,event,content] of [['at','GROUP_AT_MESSAGE_CREATE',''],['dm','C2C_MESSAGE_CREATE',''],
    ['mixed','GROUP_MESSAGE_CREATE','请问可以听吗']]) {
    const m=frame({id,content,attachments:[voice]},event).message;
    host.receive(m);
    await host.flush();
    assert.deepEqual(requests.splice(0),['interest','main']);
  }
});

test('the real profile handler consumes rejected commands before inactive chat can display raw mentions',t=>{
  const dir=mkdtempSync(join(tmpdir(),'pot-inactive-'));
  const {message,sender}=frame({content:'<@private-member> 刷新画像',
    author:{member_openid:'A',member_role:'member'},mentions:[{member_openid:'private-member'}]});
  const events=new AdminEvents(),reports=[];
  const profiles=new ProfileManager(dir,config.profileRefresh,{ready:false},{
    groups:()=>[message.groupId],changed:events.changed,host:()=>undefined,report:value=>reports.push(value),
  });
  t.after(()=>{profiles.stop();rmSync(dir,{recursive:true,force:true});});
  const ingress=new MessageIngress({
    access:{managed:true,official:true,gateOnly:()=>false,replyGranted:()=>false},
    events,profiles,members:{observe(){}},ready:()=>false,
  });
  ingress.receive({messages:{get(){}},repeater:{interrupt(){}}},message,[],sender);
  assert.equal(events.counts.received,1);
  assert.match(reports.join(''),/未受理/);
  assert.deepEqual(events.entries.live,[]);
  assert.doesNotMatch(JSON.stringify(reports),/private-member/);
});

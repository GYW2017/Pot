import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { GateHistory } from '../../bin/harness/gate-history.js';
import { buildContext } from '../../bin/harness/agents.js';
import { loadConfig } from '../../bin/harness/config.js';
import { QQGateway, translate } from '../../bin/plugin/qq/gateway.js';
import { decodeInline } from '../../bin/plugin/qq/codec/inline.js';
import { planContent } from '../../bin/plugin/qq/codec/encode.js';
import { ReplyTargets } from '../../bin/plugin/qq/codec/targets.js';
import { messageSchema } from '../../bin/shared/channel.js';
import { actionSource, contentOf, userText } from '../../bin/shared/content.js';
import { redactConversation, parseCommand } from '../../bin/harness/commands.js';
import { shareLinks } from '../../bin/harness/share-card.js';
import { mainTools } from '../../bin/harness/main-tools.js';
import { toolPolicy } from '../../bin/harness/tool-policy.js';

const groupId='qq:123:group:G';
const base={groupId,replyToId:'a',sourceIds:['a']};
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
const photo={type:'image',data:png};
const sharp=createRequire(new URL('../../bin/package.json',import.meta.url))('sharp');
const text=value=>({type:'text',text:value});
function incoming(extra) {
  const event=translate('123','GROUP_MESSAGE_CREATE',{id:'a',group_openid:'G',timestamp:new Date().toISOString(),
    author:{member_openid:'synthetic-sender'},...extra});
  assert.ok(event);
  event.message=messageSchema.parse(event.message);
  return event;
}

test('inline text, faces and real mentions preserve order with no IDs in the public markers',()=>{
  const raw='hi <@someone>🙂[<face,id=23/>] <emoji:22><qqbot-at-everyone />';
  const parts=decodeInline(raw).parts;
  assert.deepEqual(parts.map(p=>p.type),['text','mention','text','face','text','face','mention']);
  assert.doesNotMatch(JSON.stringify(parts),/someone/);
  const {message}=incoming({content:raw});
  redactConversation(message);
  assert.deepEqual(message.segments[0].inline.map(p=>p.type),parts.map(p=>p.type));
  assert.equal(message.text,'hi 〔@群成员〕🙂〔QQ表情 #23〕 〔QQ表情 #22〕〔@全体成员〕');
  assert.equal(message.mentionedBot,false);
  assert.equal(message.mentionTarget,undefined);
  assert.equal(message.noRepeat,true);
});

test('plain text escapes QQ controls across segment boundaries and leaves comparison operators alone',()=>{
  const encode=segments=>planContent({...base,segments},()=>assert.fail('untrusted mention'));
  assert.deepEqual(encode([text('a < b'),text(' > c\n中文'),text('🙂')]),{type:'text',content:'a < b > c\n中文🙂'});
  assert.equal(encode([{type:'face',id:19}]).content,'〔QQ表情 #19〕');
  for(const payload of ['<@person>','<qqbot-at-everyone />','<qqbot-at-user id="ID" />','<qqbot-cmd-enter text="x" />',
    '<emoji:4>','<faceType=4>','@everyone']) {
    const result=encode([text(payload.slice(0,2)),text(payload.slice(2))]);
    assert.ok(!result.content.includes(payload));
  }
  assert.throws(()=>encode([{type:'face',id:-1}]));
  assert.throws(()=>encode([photo,{type:'voice',data:png}]));
  assert.throws(()=>encode(Array(33).fill(photo)));
});

test('mention selector is tied to a verified event, room and expiry, never all users or an arbitrary ID',t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const targets=new ReplyTargets();
  const event=incoming({content:'给他回复',mentions:[{member_openid:'member-only'}]});
  targets.observe(event.message,event.sender);
  const segments=[{type:'mention',target:'mentioned'},text(' [点击](https://example.org) <qqbot-at-everyone />')];
  const encode=reply=>planContent({...reply,segments},targets.forReply(reply).member);
  const plan=encode(base);
  assert.equal(plan.type,'markdown');
  const body=plan.render([]);
  assert.match(body,/^<qqbot-at-user id="member-only" \/>/);
  assert.doesNotMatch(body,/<qqbot-at-everyone|\[点击\]\(/);
  for(const input of [{...base,groupId:'qq:123:group:H'},{...base,replyToId:'other'}, {...base,sourceIds:[]},
    {...base,groupId:'qq:123:friend:G'},{groupId,sourceIds:[],proactive:true}])
    assert.throws(()=>encode(input),{code:'QQ_DENIED'});
  const tools=mainTools.resolve({kind:'direct',triggers:[event.message],mentionOptions:[{source:0,mentioned:true}]},toolPolicy.parse({}),'model');
  const args={source:0,target:'sender',text:'你好'};
  for(const extra of [{source:1},{target:'all'},{target:'other'},{id:'raw-id'}])
    assert.throws(()=>tools.bind({name:'reply_mention',arguments:{...args,...extra}}),{code:'INVALID_MAIN_SCHEMA'});
  t.mock.timers.tick(3600001);
  assert.throws(()=>encode(base),{code:'QQ_DENIED'});
  targets.clear();
  assert.throws(()=>encode(base),{code:'QQ_DENIED'});
});

test('cards preserve typed nested structure without promoting prompts, signed links, coordinates or contacts',()=>{
  const {message}=incoming({message_type:101,msg_elements:[{content:'看这条分享'},{
    message_type:3,ark_data:{ark_type:'miniapp',ark_name:'小程序',prompt:'样例提示',fields:{
      tags:['one','two'],title:'标题',desc:'摘要',source:'来源',jump_url:'https://example.org/article',
      preview:'https://a.qpic.cn/img?rkey=private',extras:{entries:[{enabled:true,n:42},null]},
    }}},{message_type:3,ark_data:{ark_type:'map',prompt:'private',fields:{address:'private',lat:42}}},
    {message_type:3,ark_data:{ark_type:'contact_card',fields:{nickname:'private',avatar:'private'}}},
    {message_type:3,ark:{kv:[{key:'#LINK#',value:'https://b23.tv/a'},{key:'k',obj:[{obj_kv:[{key:'q',value:'v'}]}]}]}},
  ]});
  const [app,map,contact,old]=[...contentOf(message)].filter(s=>s.type==='card').map(s=>s.card);
  assert.deepEqual([app.type,app.name,app.prompt],['miniapp','小程序','样例提示']);
  assert.equal(app.fields.jump_url,'https://example.org/article');
  assert.equal(app.fields.extras.entries[0].n,42);
  assert.deepEqual(app.fields.tags,['one','two']);
  assert.equal(app.fields.extras.entries[1],null);
  assert.equal(old.data.kv[1].obj[0].obj_kv[0].value,'v');
  assert.ok(Object.isFrozen(app.fields.extras.entries));
  const config=loadConfig(new URL('../../config/harness.json',import.meta.url));
  for(const role of ['interest','main']){
    const h=new GateHistory(role);
    h.append(message);
    const ctx=buildContext(config,role,{kind:'direct',triggers:[message],gateHistory:h,mainHistory:h},100);
    assert.deepEqual(JSON.parse(ctx.content).cards,[{
      source:0,path:'2',type:'miniapp',title:'标题',description:'摘要',site:'来源',
    }]);
    assert.doesNotMatch(ctx.content,/样例提示|private|rkey|example.org|nickname|coordinates/);
    assert.doesNotMatch(JSON.stringify(h.snapshot()),/标题|摘要|样例提示|example.org/);
  }
  assert.equal(map.fields.lat,'〔已隐藏〕');
  assert.doesNotMatch(JSON.stringify([app.data,map.data,contact.data]),/private|rkey=/);
  assert.doesNotMatch(JSON.stringify(message),/样例提示|标题|private|example.org/);
  assert.equal(userText(message),'看这条分享');
  assert.deepEqual(shareLinks([message]),['https://b23.tv/a']);
  const {message:single}=incoming({message_type:3,ark_data:{ark_type:'future',prompt:'/status',fields:{x:Array(400).fill('item')}}});
  assert.equal(single.segments[0].card.clipped,true);
  const legacy=incoming({content:JSON.stringify({ark_data:{ark_type:'feed',fields:{title:'legacy'}}})});
  assert.equal(legacy.message.segments[0].card.fields.title,'legacy');
  const wrapped=incoming({message_type:3,ark_data:JSON.stringify({ark_type:'music_together',fields:{title:'new'}})});
  assert.equal(wrapped.message.segments[0].card.fields.title,'new');
  assert.equal(actionSource(single),false);
  assert.equal(parseCommand(single),undefined);
});

test('a multi-sticker reply passes all live checks and counts each distinct image only after delivery',async()=>{
  const picked=[],confirmed=[];
  const input={triggers:[{...base,id:'a',userId:'user',text:'来两张',attachments:[]}],stickerEnabled:true};
  const tools=mainTools.resolve(input,toolPolicy.parse({}),'model');
  const call=()=>tools.bind({name:'reply_sticker',arguments:{mood:'开心',additionalMoods:['猫','猫'],text:'给你'}});
  const ctx={groupId,allowed:()=>true,signal:AbortSignal.timeout(1500),
    host:{phase:'initial',active:()=>true,stickers:{async pick(_,label,signal,seen){
      if(seen.has(label))return;
      picked.push(label);
      return {data:png,digest:label,description:label,valid:()=>true,delivered:()=>confirmed.push(label)};
    }},async send(segments,signal,sequence,id,guard){
      assert.deepEqual(confirmed,[]);
      assert.deepEqual(segments.map(s=>s.type),['text','image','image']);
      guard();
    }}};
  await call().invoke(ctx);
  assert.deepEqual(picked,['开心','猫']);
  assert.deepEqual(confirmed,picked);
  await assert.rejects(call().invoke({...ctx,host:{...ctx.host,send:async()=>{throw Error('ambiguous');}}}),/ambiguous/);
  assert.deepEqual(confirmed,['开心','猫']);
});

test('material upload rejects unsafe destinations, bad receipts, partial uploads and revocation without posting a message',async t=>{
  for(const failure of ['url','etag','link','revoked','ambiguous']){
    let allowed=true,posts=0,puts=0;
    const gateway=new QQGateway({appId:'123',appSecret:'fake'},{allowReply:()=>allowed},{
      async api(path){
        if(path==='/app/getAppAccessToken')return {access_token:'fake',expires_in:600};
        if(path.endsWith('prepare'))return {upload_id:'id',presigned_url:failure==='url'?'https://not-cos.example.org/':
          'https://fixture-123.cos.ap-guangzhou.myqcloud.com/object'};
        if(path.endsWith('complete')){
          if(failure==='revoked')allowed=false;
          return {url:failure==='link'?'https://external.example.org/img':'qqbot-media://image/v1/sample'};
        }
        if(path.endsWith('/messages'))posts++;
        throw Error('ambiguous');
      },
      async putMaterial(url,bytes){puts++;return failure==='etag'?'bad':createHash('md5').update(bytes).digest('hex');}
    });
    t.after(()=>gateway.close());
    await assert.rejects(gateway.send({...base,segments:[photo,text('中间'),photo]},AbortSignal.timeout(1000)),
      {code:failure==='revoked'?'QQ_DENIED':failure==='ambiguous'?'QQ_SEND':'QQ_MATERIAL'});
    assert.equal(puts,failure==='url'?0:1);
    assert.equal(posts,failure==='ambiguous'?1:0);
  }
});

test('material URLs slide for one idle day, remain scoped and survive over a hundred other uploads',async t=>{
  const {Materials}=await import('../../bin/plugin/qq/codec/materials.js');
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
  const materials=new Materials(),day=24*3600000;
  t.after(()=>materials.clear());
  let uploads=0;
  const io={signal:new AbortController().signal,check(){},
    async post(path){
      if (path.endsWith('prepare')) return {upload_id:'id',presigned_url:'https://bucket.cos.test.myqcloud.com/img'};
      return {url:'qqbot-media://image/v1/ref'+(++uploads)};
    },
    async put(_,data){return createHash('md5').update(data).digest('hex');}};
  const render=async group=>{
    const batch=await materials.render(group,[png],io);
    batch.confirm();
    return batch.items;
  };
  const first=await render('A');
  for(let i=0;i<101;i++) await render('G'+i);
  t.mock.timers.tick(day-1);
  assert.deepEqual(await render('A'),first);
  t.mock.timers.tick(1);
  assert.deepEqual(await render('A'),first);
  assert.equal(uploads,102);
  t.mock.timers.tick(day-1);
  const ambiguous=await materials.render('A',[png],io);
  assert.deepEqual(ambiguous.items,first);
  t.mock.timers.tick(1);
  const replacement=await render('A');
  assert.notDeepEqual(replacement,first);
  ambiguous.invalidate();
  assert.deepEqual(await render('A'),replacement);
  assert.equal(uploads,103);
});

test('Markdown material dimensions follow EXIF rotation',async()=>{
  const {Materials}=await import('../../bin/plugin/qq/codec/materials.js');
  const jpeg=await sharp({create:{width:3,height:2,channels:3,background:'white'}})
    .jpeg().withMetadata({orientation:6}).toBuffer();
  const io={signal:AbortSignal.timeout(1000),check(){},
    async post(path){
      if(path.endsWith('prepare'))return {upload_id:'id',presigned_url:'https://bucket.cos.test.myqcloud.com/img'};
      return {url:'qqbot-media://image/v1/rotated'};
    },
    async put(_,data){return createHash('md5').update(data).digest('hex');}};
  const batch=await new Materials().render('G',[jpeg],io);
  assert.match(batch.items[0],/图片 #2px #3px/);
  batch.invalidate();
});

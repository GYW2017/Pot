import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,copyFileSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Harness} from '../../bin/harness/harness.js';
import {ModelRouter} from '../../bin/harness/models.js';
import {loadConfig} from '../../bin/harness/config.js';
import {recognitionScope} from '../../bin/harness/recognition.js';
import {InterestSettings} from '../../bin/admin/interest-settings.js';
import {modelReply,tool} from './tool-fixtures.mjs';

const room='qq:123:group:one',other='qq:123:group:two',dm='qq:123:friend:alice';
const message=(id,text,extra={})=>({id,text,groupId:room,userId:'alice',...extra});
const high={reply:true,reason:'感兴趣',interestScore:10};
function setup(t,respond,ports={},options={}) {
  const dir=mkdtempSync(join(tmpdir(),'pot-plan-'));
  copyFileSync(new URL('../../config/harness.defaults.json',import.meta.url),join(dir,'harness.defaults.json'));
  const file=join(dir,'harness.json');
  const config={...loadConfig(file),directWindowMs:0,...options};
  const requests=[],sent=[],tasks=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    const data=JSON.parse(req.content);
    const call={role:req.role,system:req.system,tools:req.tools,data,id:data.triggerIds?.at(-1)};
    requests.push(call);
    const result=await respond(call);
    return result?.toolCall ? result : modelReply(result??(req.role==='interest' ? high : {text:'回复'}));
  }}});
  const host=new Harness(config,{models,onTask:j=>tasks.push(j),
    output:{async send(r){sent.push(r);return {id:'reply'+sent.length};}},...ports});
  t.after(async()=>{await host.stop();rmSync(dir,{recursive:true,force:true});});
  const turn=async(...messages)=>{for(const m of messages)host.receive(m);await host.flush();};
  return {dir,file,config,host,turn,requests,sent,tasks};
}

test('noncontiguous focus resolves a middle quote only for a later trigger',async t=>{
  for (const earlier of [true,false]) {
    const {turn,requests}=setup(t,({role,id})=>{
      if (role==='interest') return id==='b' ? {...high,focus:[0,2]} : {reply:false};
    },{},{historyWindowKiB:{interest:48,main:64,ambient:0}});
    const link={replyToId:'late'};
    await turn(message('old','root'));
    await turn(message('a','first',earlier?link:{}),message('late','middle',{replyToId:'old'}),
      message('b','second',earlier?{}:link));
    const {data}=requests.find(c=>c.role==='main');
    assert.deepEqual(data.triggerIds,['a','b']);
    assert.deepEqual(data.messages.map(row=>row.id),['a','b']);
    assert.deepEqual((data.linkedContext??[]).map(row=>row.id),earlier?[]:['old','late']);
  }
});

test('ambient is bounded read-only turn data after focus, never a persistent or future trigger',async t=>{
  const {host,turn,requests}=setup(t,({role,id})=>{
    if (role==='interest') return id==='after' ? {...high,focus:[1],context:{ambient:'extended'}} :
      id==='none' ? {...high,context:{ambient:'none'}} : {reply:false};
  });
  await turn(message('foreign','别的群',{groupId:other}));
  await turn(message('old','过期背景',{timestamp:Date.now()-16*60000}));
  await turn(message('gone','撤回前'));
  host.withdraw(room,'gone');
  await turn(message('src','上一句',{attachments:[{id:'x',kind:'image',description:'蓝色的猫'}]}));
  await turn(message('other','无关前文'),message('chosen','这只呢'),message('after','未来消息'));
  const call=requests.find(c=>c.role==='main');
  assert.deepEqual(call.data.triggerIds,['chosen']);
  assert.deepEqual(call.data.messages.map(m=>m.id),['chosen']);
  assert.deepEqual(call.data.recentAmbient.map(m=>m.id),['src','other']);
  assert.equal(call.data.recentAmbient[0].image,'蓝色的猫');
  assert.doesNotMatch(JSON.stringify(call.data),/过期背景|撤回前|未来消息|别的群/);
  assert.doesNotMatch(JSON.stringify(host.mainHistories.get(room).snapshot()),/上一句|无关前文/);
  await turn(message('noise','这次也不带上'));
  await turn(message('none','新话题'));
  assert.equal(requests.at(-1).data.recentAmbient,undefined);
  assert.equal(requests.at(-1).system,call.system);
});

test('short context uses a UTF-8 budget and excludes secrets, prior admissions and self replies',async t=>{
  const {turn,requests}=setup(t,({role,id})=>{
    if (role==='interest') return id==='go'||id==='first'?high:{reply:false};
  });
  await turn(message('first','前一个话题'));
  await turn(...Array.from({length:8},(_,i)=>message('row'+i,'😀'.repeat(250)+i)));
  await turn(message('token','https://example.org/?rkey=secret'));
  await turn(message('go','接话'));
  const tail=requests.at(-1).data.recentAmbient;
  assert.ok(tail.length>0 && tail.length<=8 && Buffer.byteLength(JSON.stringify(tail))<=4096);
  assert.ok(tail.every(m=>m.id.startsWith('row') && !m.text.includes('�')));
});

test('gate-selected originals reach Main without another agent or a legacy lookup',async t=>{
  const {turn,requests}=setup(t,({role,id})=>{
    if(role==='interest') return id==='no'?{reply:false}:id==='deep'?
      {...high,related:['no'],needRag:true,context:{mention:true}}:high;
  });
  await turn(message('no','不接话',{mentionedBot:true}));
  await turn(message('short','你好',{mentionedBot:true}));
  await turn(message('deep','前面两人的说法有何区别'));
  assert.deepEqual(requests.map(r=>r.role),['interest','interest','main','interest','main']);
  assert.equal(requests.at(-1).data.linkedContext[0].text,'不接话');
  assert.equal(requests.at(-1).data.mention,undefined);
});

test('a distant quoted @ preserves its original across gate latency, excluding later arrivals',{timeout:3000},async t=>{
  const hold=Promise.withResolvers(),started=Promise.withResolvers();
  const {host,turn,requests,sent}=setup(t,({role,id})=>{
    if(role==='interest' && id==='ask'){started.resolve();return hold.promise;}
    if(role==='interest')return {reply:false};
  });
  await turn(message('old','被引用的旧话题'),...Array.from({length:12},(_,i)=>message('n'+i,'其他话题'+i)));
  host.receive(message('ask','这个怎么看',{mentionedBot:true,replyToId:'old'}));
  await started.promise;
  host.receive(message('later','未来消息',{userId:'other'}));
  assert.equal(sent.length,0);
  hold.resolve(high);
  await host.flush();
  const mains=requests.filter(r=>r.role==='main');
  assert.equal(mains.length,1);
  assert.equal(mains[0].data.linkedContext[0].text,'被引用的旧话题');
  assert.doesNotMatch(JSON.stringify(mains),/未来消息/);
});

test('group settings persist independently, take effect live and never leak into Main or another room',async t=>{
  const {config,turn,file,dir,requests,sent}=setup(t,({role})=>role==='interest'?{...high,interestScore:5}:undefined);
  const scope=recognitionScope(room);
  const settings=new InterestSettings(config,file,()=>[scope]);
  const next={proactiveInterestThreshold:4,attentionNote:'本群专属暗号'};
  const original=readFileSync(file,'utf8');
  for (const bad of [{attentionNote:'字'.repeat(201)},{attentionNote:'x\u202e'},{persona:'坏'},{directInterestThreshold:11}])
    assert.throws(()=>settings.save({scope,previous:{},next:bad}));
  assert.throws(()=>settings.save({scope:recognitionScope(other),previous:{},next}));
  settings.save({scope,previous:{},next});
  assert.throws(()=>settings.save({scope,previous:{},next}));
  assert.equal(readFileSync(file,'utf8'),original);
  assert.deepEqual(loadConfig(file).interestGroups[scope],next);
  await turn(message('one','同样的提问'));
  await turn(message('two','同样的提问',{groupId:other}));
  assert.deepEqual(sent.map(r=>r.replyToId),['one']);
  assert.deepEqual(requests.filter(r=>r.system.includes('本群专属暗号')).map(r=>[r.role,r.id]),[['interest','one']]);
  settings.save({scope,previous:next,next:{}});
  assert.deepEqual(JSON.parse(readFileSync(join(dir,'interest.local.json'),'utf8')),{byGroup:{}});
  await turn(message('three','同样的提问'));
  assert.equal(sent.length,1);
});

test('private quotes use only earlier messages in the same conversation without needing an archive',async t=>{
  const {host,turn,requests}=setup(t,()=>undefined,{}, {recentMessages:0});
  for (let i=0;i<10;i++) {
    host.receive(message('p'+i,'private '+i,{groupId:dm,isSelf:true,replyToId:'p'+(i-1)}));
    host.receive(message('p'+i,'unrelated',{groupId:'qq:123:friend:other',isSelf:true}));
  }
  await turn(message('ask','这是谁说的',{groupId:dm,explicit:true,replyToId:'p9'}));
  assert.deepEqual(requests.map(r=>r.role),['interest','main']);
  for (const {data} of requests) {
    const [quote]=data.archivedQuotes;
    assert.deepEqual([quote,...quote.parents].map(q=>q.text),Array.from({length:8},(_,i)=>'private '+(9-i)));
    assert.doesNotMatch(JSON.stringify(data.archivedQuotes),/unrelated/);
  }
});

test('plain private turns skip Interest, retain quiet and defer semantics, and never duplicate the first half',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const {host,requests,sent,turn}=setup(t,({role,id})=>{
    if (role==='main' && id==='quiet') return {quiet:true};
    if (role==='main' && id==='half') return {defer:true};
  },{},{directWindowMs:3000});
  const pm=(id,text,extra)=>message(id,text,{groupId:dm,explicit:true,...extra});
  await turn(pm('quiet','不用回复'));
  assert.equal(sent.length,0);
  host.receive(pm('half','等下，还有'));
  t.mock.timers.tick(3000);
  await host.scheduler.idle();
  host.receive(pm('rest','这个问题'));
  t.mock.timers.tick(3000);
  await host.scheduler.idle();
  assert.deepEqual(requests.map(c=>c.role),['main','main','main']);
  assert.deepEqual(sent.map(r=>r.sourceIds),[['half','rest']]);
  assert.equal(requests.at(-1).data.messages.filter(m=>m.id==='half').length,1);
  await turn(pm('quoted','看看上面',{unresolvedQuote:true}));
  assert.equal(requests.at(-2).role,'interest');
});

function lookup(t) {
  const started=Promise.withResolvers(),release=Promise.withResolvers(),queries=[];
  const state=setup(t,({role,id,data})=>{
    if (role==='main' && data.goal) return {query:'显卡价格 2026'};
    if (role==='main' && id==='ask' && !data.web) return {text:'查一下',webFetch:{prompt:'显卡价格'}};
  },{research:async (group,task,signal)=>{
    queries.push({group,task,signal});
    if (queries.length===1) {
      started.resolve();
      return release.promise;
    }
    return {status:'found',sources:[],summary:'新资料'};
  }});
  state.host.receive(message('ask','查一下显卡价格',{mentionedBot:true}));
  return {...state,started:started.promise,release,queries};
}

test('a scoped web amendment replaces stale research once and binds the final delivery to both sources',
  {timeout:3000},async t=>{
  const {host,started,requests,queries,sent,release}=lookup(t);
  await started;
  assert.equal(host.receive(message('note','补一句要 2026 版')).status,'observed');
  await host.flush();
  release.resolve({status:'found',sources:[],summary:'过期资料'});
  assert.equal(queries[0].signal.aborted,true);
  assert.deepEqual(queries.map(q=>q.task.prompt),['显卡价格','显卡价格 2026']);
  assert.deepEqual(requests.map(r=>r.role),['interest','main','main','main']);
  assert.deepEqual(requests[2].data,{goal:'显卡价格',notes:['补一句要 2026 版']});
  assert.equal(requests[2].tools,undefined);
  assert.deepEqual(sent.map(r=>[r.replyToId,r.sequence,r.sourceIds]),[['ask',1,['ask']],['ask',2,['ask','note']]]);
  assert.equal(requests.at(-1).data.web.summary,'新资料');
  assert.deepEqual(requests.at(-1).data.lookupSupplements,['补一句要 2026 版']);
  assert.equal(requests.at(-1).tools,undefined);
  assert.doesNotMatch(JSON.stringify(host.mainHistories.get(room).snapshot()),/2026|新资料/);
});

test('explicit cancellation interrupts only the adjacent lookup without delivering another message',
  {timeout:3000},async t=>{
  const {host,started,queries,sent}=lookup(t);
  await started;
  assert.equal(host.receive(message('stop','算了不用查了')).status,'observed');
  await host.flush();
  assert.equal(queries[0].signal.aborted,true);
  assert.deepEqual(sent.map(r=>r.sequence),[1]);
  assert.equal(host.delegations.snapshot(String).length,0);
});

test('a message by a different member breaks adjacency and never enters the frozen result',
  {timeout:3000},async t=>{
  const {host,started,queries,release,requests,sent}=lookup(t);
  await started;
  assert.notEqual(host.receive(message('other','不用查了',{userId:'bob'})).status,'observed');
  assert.notEqual(host.receive(message('late','补一句只看去年')).status,'observed');
  release.resolve({status:'empty',sources:[]});
  await host.flush();
  assert.equal(queries.length,1);
  const final=requests.find(r=>r.data.web);
  assert.doesNotMatch(JSON.stringify(final.data),/不用查了|去年/);
  assert.deepEqual(sent.filter(r=>r.replyToId==='ask').map(r=>r.sequence),[1,2]);
});

test('an accepted memory lookup can take a supplement, and recalling it cancels the result',
  {timeout:3000},async t=>{
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  const {host,sent,requests}=setup(t,({role,data})=>role==='main'&&!data.followUp?tool('recall_memory',{}):undefined,
    {profiles:{async get(){started.resolve();return release.promise;}}});
  host.receive(message('a','记得吗',{mentionedBot:true}));
  await started.promise;
  assert.equal(host.receive(message('extra','补充一下，看上周的')).status,'observed');
  host.withdraw(room,'extra');
  release.resolve('提取结果');
  await host.flush();
  assert.deepEqual(sent.map(r=>r.sequence),[1]);
  assert.deepEqual(requests.map(c=>c.role),['interest','main']);
});

test('a history amendment stays in the final answer and does not change the database query or permissions',
  {timeout:3000},async t=>{
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  const queries=[];
  const {host,requests,sent}=setup(t,({role,data})=>{
    if (role==='main' && !data.toolFeedback) return tool('history_exact',{from:'07:00',to:'08:00'});
  },{archive:{
    groupProfile(){},prepareGroup(){},
    async withHistory(last,first,request,signal,answer){
      queries.push(request);
      started.resolve();
      await release.promise;
      return answer({status:'complete',items:[]},signal);
    },
  }});
  host.receive(message('history','帮我查一下七点的群记录',{mentionedBot:true}));
  await started.promise;
  const update=host.receive(message('format','补充一下，用一句话概括'));
  assert.equal(update.status,'observed');
  assert.ok(update.turnId);
  assert.equal(update.turnId,host.delegations.snapshot(()=>'*')[0].turnId);
  release.resolve();
  await host.flush();
  assert.equal(queries.length,1);
  assert.equal(queries[0].args.from,'07:00');
  assert.deepEqual(sent.map(r=>r.sequence),[1,2]);
  assert.deepEqual(requests.at(-1).data.lookupSupplements,['补充一下，用一句话概括']);
  assert.equal(requests.at(-1).tools,undefined);
});

test('pending receipts take cancellations and amendments before admitting any work',{timeout:4000},async t=>{
  for (const mode of ['cancel','withdraw','amend','failed']) {
    const ack=Promise.withResolvers(),release=Promise.withResolvers();
    const sends=[],queries=[];
    const {host,requests}=setup(t,({role,data})=>{
      if (data.goal) return '```json\n{"query":"2026年5月 显卡"}\n```';
      if (role==='main' && !data.web) return {text:'查一下',webFetch:{prompt:'显卡价格'}};
    },{output:{async send(reply){
      sends.push(reply);
      if(reply.sequence===1) {
        ack.resolve();await release.promise;
        if(mode==='failed')throw Error('receipt uncertain');
      }
    }},research:async (_,task)=>{queries.push(task.prompt);return {status:'found',sources:[]};}});
    host.receive(message('ask','帮我查一下',{mentionedBot:true}));
    await ack.promise;
    assert.equal(host.receive(message('change',mode==='cancel'?'算了不用查了':'补一句只看 2026/05 以后')).status,'observed');
    if(mode==='withdraw')host.withdraw(room,'change');
    assert.deepEqual(queries,[]);
    release.resolve();
    await host.flush();
    assert.deepEqual(queries,mode==='amend'?['2026年5月 显卡']:[]);
    assert.deepEqual(sends.map(r=>r.sequence),mode==='amend'?[1,2]:[1]);
    assert.equal(requests.filter(r=>r.role==='interest').length,1);
  }
});

test('invalid query rewrites retry and only format errors can reuse the public goal',{timeout:4000},async t=>{
  for(const mode of ['malformed','recover','refuse','unsafe','url']){
    const started=Promise.withResolvers(),release=Promise.withResolvers();
    const queries=[];
    const url=mode==='url'?'https://example.org/guide':undefined;
    let rewrites=0;
    const {host,requests}=setup(t,({role,data})=>{
      if (data.goal) {
        rewrites++;
        if(mode==='refuse')return {query:null};
        if(mode==='unsafe')return {query:'https://example.org/private'};
        if(mode==='recover'&&rewrites===2)return {query:'公开价格 中英文'};
        return '{broken';
      }
      if(role==='main'&&!data.web)return {text:'查一下',webFetch:{prompt:'公开价格',url}};
    },{research:async (_,task)=>{
      queries.push(task.prompt);
      if(queries.length===1){started.resolve();return release.promise;}
      return {status:'empty',sources:[]};
    }},{outputRetries:1});
    host.receive(message('ask','查一下 '+(url??'价格'),{mentionedBot:true}));
    await started.promise;
    assert.equal(host.receive(message('note','只要中/英文')).status,'observed');
    release.resolve({status:'found',sources:[]});
    await host.flush();
    const expected={malformed:['公开价格','公开价格'],recover:['公开价格','公开价格 中英文']};
    assert.deepEqual(queries,expected[mode]??['公开价格']);
    assert.equal(rewrites,mode==='url'?0:expected[mode]?2:1);
    assert.equal(requests.at(-1).data.web.status,mode==='url'?'found':expected[mode]?'empty':'blocked');
    assert.deepEqual(requests.at(-1).data.lookupSupplements,['只要中/英文']);
  }
});

test('a photo follow-up keeps both sides of a correction and only the hostname of a background link',async t=>{
  const started=Promise.withResolvers(),done=Promise.withResolvers();
  const {host,requests,sent,turn}=setup(t,({role,id,data})=>{
    if (role==='interest') return id==='photo'?{...high,related:['a','b']}:{reply:false};
    if (role==='main' && !data.followUp) return tool('inspect_image',{source:1,images:[1]});
  },{inspect:async()=>{started.resolve();return done.promise;}});
  await turn(message('a','蓝色的就是新版 https://example.org/private/path?q=abc'),
    message('b','那是测试版，正式版是红色',{userId:'bob'}));
  host.receive(message('photo','那这个呢',{mentionedBot:true,attachments:[
    {id:'img',kind:'image',description:'红色外包装'}]}));
  await started.promise;
  assert.deepEqual(sent.map(r=>r.sequence),[1]);
  host.receive(message('later','后来补充的说法',{userId:'bob'}));
  done.resolve({status:'observed',basis:'红色'});
  await host.flush();
  const mains=requests.filter(c=>c.role==='main');
  assert.equal(mains.length,2);
  for (const {data} of mains) {
    assert.deepEqual(data.linkedContext.map(r=>r.userId),['alice','bob']);
    assert.match(data.linkedContext[0].text,/蓝色.*example\.org/);
    assert.match(data.linkedContext[1].text,/正式版是红色/);
    assert.equal(data.messages.at(-1).attachments[0].description,'红色外包装');
    assert.doesNotMatch(JSON.stringify(data),/private\/path|q=abc|后来补充/);
  }
  assert.equal(mains[1].data.imageDetail.basis,'红色');
  assert.deepEqual(sent.map(r=>r.sequence),[1,2]);
  assert.doesNotMatch(JSON.stringify(host.mainHistories.get(room).snapshot()),/测试版|example\.org/);
});

test('disabling ambient context still permits explicitly selected references and never admits revoked data',async t=>{
  const {turn,requests,host,config}=setup(t,({role,id})=>{
    if (role==='interest')return id==='ask'?{...high,related:['gone','selected']}:{reply:false};
  });
  config.historyWindowKiB.ambient=0;
  await turn(message('gone','不应再出现'),message('selected','指定原话'),message('chatter','随口一说'));
  host.withdraw(room,'gone');
  await turn(message('ask','他说的是什么意思？',{mentionedBot:true}));
  const data=requests.at(-1).data;
  assert.equal(data.recentAmbient,undefined);
  assert.deepEqual(data.linkedContext.map(r=>r.text),['指定原话']);
  assert.doesNotMatch(JSON.stringify(data),/不应再出现|随口一说/);
});

test('the 2 KiB linked budget prioritizes the original direct quote over newer gate guesses',async t=>{
  const {turn,requests}=setup(t,({role,id})=>role==='interest'?
    id==='ask'?{...high,related:['d','c','b']}:{reply:false}:undefined);
  const album=Array.from({length:4},(_,i)=>({id:'p'+i,kind:'image',description:'画'.repeat(80)}));
  await turn(message('root','直接引用的原文'+'蓝'.repeat(140),{attachments:album}));
  for(const id of ['b','c','d'])await turn(message(id,'猜的前文'+'橙'.repeat(150),{attachments:album}));
  await turn(message('ask','原文说了什么',{replyToId:'root',mentionedBot:true}));
  const {linkedContext}=requests.at(-1).data;
  assert.equal(linkedContext[0].id,'root');
  assert.match(linkedContext[0].text,/直接引用的原文/);
  assert.equal(linkedContext[0].media.length,4);
  assert.ok(Buffer.byteLength(JSON.stringify(linkedContext))<=2048);
});

test('a reference through a skipped message pins a known ancestor outside the Main window once',async t=>{
  const {turn,requests,config}=setup(t,({role,id})=>role==='interest'?
    id==='middle'?{reply:false}:high:undefined);
  config.historyWindowKiB.main=2;
  config.recentMessages=2;
  await turn(message('root','祖先原文'));
  await turn(message('middle','中间引用',{replyToId:'root'}));
  for(let i=0;i<12;i++)await turn(message('pad'+i,'噪音'.repeat(140)));
  assert.ok(!requests.at(-1).data.messages.some(m=>m.id==='root'));
  await turn(message('ask','原来说的是什么',{replyToId:'middle',mentionedBot:true}));
  const data=requests.at(-1).data;
  assert.deepEqual(data.linkedContext.map(m=>m.id),['middle']);
  assert.deepEqual(data.messages.filter(m=>m.id==='root').map(m=>m.text),['祖先原文']);
});

test('slow rooms keep recent background beyond two minutes but still discard old chatter',async t=>{
  const {turn,requests,config}=setup(t,({role,id})=>role==='interest'?id.startsWith('ask')?high:{reply:false}:undefined);
  await turn(message('old','旧聊天',{timestamp:Date.now()-16*60000}));
  await turn(message('last','仍在讨论',{timestamp:Date.now()-3*60000}));
  await turn(message('ask','那个呢'));
  assert.deepEqual(requests.at(-1).data.recentAmbient.map(m=>m.id),['last']);
  config.ambientMinutes=2;
  await turn(message('slow','三分钟前的闲聊',{timestamp:Date.now()-3*60000}));
  await turn(message('ask2','现在呢'));
  assert.equal(requests.at(-1).data.recentAmbient,undefined);
});

test('promoting a negative gate decision preserves the focused requester and delivery target',async t=>{
  const {turn,requests,sent}=setup(t,({role})=>role==='interest'?
    {reply:false,reason:'直接请求',interestScore:9,focus:[0]}:{text:'reply'});
  await turn(message('71','你觉得呢'),message('72','去吃饭了',{userId:'bob'}));
  assert.deepEqual(requests.filter(r=>r.role==='main').map(r=>r.data.triggerIds),[['71']]);
  assert.deepEqual(sent.map(r=>r.replyToId),['71']);
});

test('only an explicit extended request crosses known and self rows, with at most 16 ambient items',async t=>{
  const {host,turn,requests}=setup(t,({role,id})=>{
    if (role!=='interest') return;
    if (id==='more') return {...high,context:{ambient:'extended'},related:['r0']};
    if (id==='normal'||id==='boundary') return high;
    return {reply:false};
  });
  await turn(...Array.from({length:12},(_,i)=>message('r'+i,'线索 '+i)));
  await turn(message('normal','先说第一点'));
  const normal=requests.at(-1).data;
  assert.deepEqual(normal.recentAmbient.map(m=>m.id),Array.from({length:8},(_,i)=>'r'+(i+4)));
  await turn(...Array.from({length:7},(_,i)=>message('s'+i,'补充 '+i)));
  await turn(message('more','还有更早的背景吗'));
  const data=requests.at(-1).data;
  assert.deepEqual(data.recentAmbient.map(m=>m.id),[
    ...Array.from({length:9},(_,i)=>'r'+(i+3)),...Array.from({length:7},(_,i)=>'s'+i)]);
  assert.deepEqual(data.linkedContext.map(m=>m.id),['r0']);
  assert.equal(data.imageOptions,undefined);
  assert.doesNotMatch(JSON.stringify(host.mainHistories.get(room).snapshot()),/线索|补充/);
  await turn(message('boundary','新问题'));
  assert.equal(requests.at(-1).data.recentAmbient,undefined);
});

test('the extended request respects disabled ambient context and can still pin explicit evidence',async t=>{
  const {turn,requests}=setup(t,({role,id})=>role==='interest' ?
    id==='go'?{...high,context:{ambient:'extended'},related:['known']}:{reply:false}:undefined,{}, {recentMessages:0});
  await turn(message('known','第一句'),message('other','第二句'));
  await turn(message('go','接话'));
  assert.equal(requests.at(-1).data.recentAmbient,undefined);
  assert.deepEqual(requests.at(-1).data.linkedContext.map(m=>m.id),['known']);
});

test('extended ambient text can cross the ordinary image permission boundary but cannot offer those images',async t=>{
  const {turn,requests}=setup(t,({role,id})=>role==='interest'?
    id==='go'?{...high,context:{ambient:'extended'}}:{reply:false}:undefined,
    {inspect:async()=>assert.fail(),detailReady:()=>true},{recentMessages:8});
  const photo=id=>message(id,'图 '+id,{attachments:[{id:'image'+id,kind:'image',description:'猫'}]});
  await turn(photo('old'),...Array.from({length:8},(_,i)=>message('t'+i,'内容 '+i)),photo('new'));
  await turn(message('go','刚刚那张图呢'));
  const data=requests.at(-1).data;
  assert.ok(data.recentAmbient.some(m=>m.id==='old'));
  assert.deepEqual(data.imageOptions.map(m=>m.messageId),['new']);
});

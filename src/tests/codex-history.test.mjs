import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPi } from '../../bin/bridge/pi.js';
import { requestSchema } from '../../bin/bridge/protocol.js';
import { loadConfig } from '../../bin/harness/config.js';
import { messageSchema } from '../../bin/harness/contracts.js';
import { GateHistory } from '../../bin/harness/gate-history.js';
import { codexHistory, HistoryPrefixes } from '../../bin/harness/codex-history.js';
import { PiProvider } from '../../bin/harness/pi-provider.js';
import { ModelRouter } from '../../bin/harness/models.js';
import { UsageMeter } from '../../bin/harness/usage.js';
import { offlineCodex } from './codex-fixture.mjs';

const cfg = loadConfig(new URL('../../config/harness.json',import.meta.url));
const target = {provider:'openai-codex',model:'gpt-6-luna',ready:true,reasoning:'none',images:true,search:false};
const row = (id,text,extra={})=>messageSchema.parse({
  groupId:'qq:123:group:fixture',id:String(id),text,userId:'a',timestamp:1700000000000,...extra,
});

function history(role) {
  const h=new GateHistory(role);
  for(let i=0;i<400;i++)h.append(row(i,'聊天样本 '+i+'，请检查图书馆的书架位置和书籍种类。'.repeat(2)));
  return h;
}

function setup(fail=false) {
  const calls=[], meter=new UsageMeter();
  const runtime={
    getModel:(provider,id)=>({provider,id,reasoning:false,input:['text'],api:'openai-codex-responses'}),
    async completeSimple(_,ctx,options) {
      const parts=ctx.messages.map(m=>{
        assert.equal(m.role,'user');
        return JSON.parse(m.content);
      });
      options.onProviderStreamEvent({response:{usage:{input_tokens_details:{cached_tokens:0}}}});
      const tail=parts.at(-1);
      calls.push({parts,id:options.sessionId,system:ctx.systemPrompt});
      const value=tail.recentIds ? {summary:'',sourceIndexes:[]} :
        tail.kind==='batch' ? {reply:false,needRag:false} : {text:'ok'};
      return {stopReason:'stop',content:[{type:'text',text:fail&&calls.length===1?'malformed':JSON.stringify(value)}],
        usage:{input:1200,cacheRead:0,cacheWrite:0,output:5,totalTokens:1205}};
    },
  };
  const pi=createPi({deepseek:false,openai:false},undefined,{runtime,selection:target});
  const provider=Object.assign(Object.create(PiProvider.prototype),{native:true,
    async exchange(method,params,signal,timeout,decode){
      const frame=requestSchema.parse({id:'fixture',method,params});
      const result=await pi.complete(frame.params,signal);
      return decode(result,result.usage);
    },
  });
  const router=new ModelRouter({...cfg,outputRetries:1},'deepseek',{'openai-codex':provider},e=>meter.record(e),target);
  return {router,calls,meter};
}

for(const role of ['main','interest'])test(role+' keeps Codex history blocks stable when a distant quote is pinned',async()=>{
  const h=history(role), {router,calls,meter}=setup();
  const ask=async m=>{
    h.append(m);
    const signal=AbortSignal.timeout(2000);
    return router.ask(role,{kind:role==='main'?'direct':'batch',triggers:[m],gateHistory:h,mainHistory:h,
        profile:role==='main'?'temporary '+m.id:undefined,scheduleEnabled:role==='main'},signal);
  };
  await ask(row('a','first turn'));
  await ask(row('b','quoted turn',{replyToId:'0'}));
  assert.equal(calls.length,2);
  const [a,b]=calls;
  assert.equal(a.id,b.id);
  assert.equal(a.system,b.system);
  assert.ok(a.parts.length>=2);
  assert.deepEqual(b.parts.slice(0,a.parts.length-1),a.parts.slice(0,-1));
  assert.ok(b.parts.slice(0,-1).every(p=>!p.triggerIds && !p.profile && !p.kind && !p.linkedHistory));
  const current=b.parts.at(-1);
  assert.deepEqual(current.triggerIds,['b']);
  assert.equal(current.linkedHistory[0].id,'0');
  assert.equal(current.messages.at(-1).text,'quoted turn');
  if(role==='main') assert.equal(current.profile,'temporary b');
  assert.ok(!JSON.stringify(b).includes('temporary a'));
  const ids=b.parts.flatMap(p=>p.messages.map(m=>m.id));
  assert.equal(new Set(ids).size,ids.length);
  assert.equal(ids.length+current.linkedHistory.length,h.stats().messages);
  assert.ok(!ids.includes('0'));
  const stats=meter.snapshot();
  assert.equal(stats.recent[0].historyPrefix.matched,a.parts.length-1);
  assert.equal(stats.recent[0].hitRate,0); // Local equality is never billed as a hit.
  assert.doesNotMatch(JSON.stringify(stats),/first turn|quoted turn|temporary|fixture/);
});

test('in-flight work and read-only lookup results change only the final prompt block',async()=>{
  const h=history('main'),{router,calls,meter}=setup();
  for(const [id,extra] of [
    ['a',{pendingTasks:['processing'],unsupportedEdits:[0]}],
    ['b',{followUp:true}],
    ['c',{followUp:true,toolFeedback:{name:'history_exact',data:{items:[]}}}],
  ]){
    const m=row(id,'question',{explicit:true});
    h.append(m);
    await router.ask('main',{kind:'direct',triggers:[m],mainHistory:h,...extra},AbortSignal.timeout(2000));
  }
  const [a,b,c]=calls;
  assert.equal(a.system,b.system);
  assert.equal(b.system,c.system);
  assert.equal(b.parts.at(-1).followUp,true);
  assert.equal(c.parts.at(-1).toolFeedback.name,'history_exact');
  assert.equal(c.parts.at(-1).pendingTasks,undefined);
  assert.ok(a.parts.length>1);
  assert.equal(meter.snapshot().recent[0].historyPrefix.matched,b.parts.length-1);
});

test('a retry changes only the final message and never replays a later turn',async()=>{
  const h=history('main'), {router,calls,meter}=setup(true);
  const first=row('one','ask'), last=row('two','next');
  h.append(first);h.append(last);h.append(row('future','must stay hidden'));
  await router.ask('main',{kind:'direct',triggers:[first,last],mainHistory:h},AbortSignal.timeout(2000));
  assert.equal(calls.length,2);
  assert.deepEqual(calls[0].parts.slice(0,-1),calls[1].parts.slice(0,-1));
  for(const call of calls) {
    assert.deepEqual(call.parts.at(-1).triggerIds,['one','two']);
    assert.deepEqual(call.parts.at(-1).messages.slice(-2).map(m=>m.id),['one','two']);
    assert.doesNotMatch(JSON.stringify(call.parts),/must stay hidden/);
  }
  assert.ok(calls[1].parts.at(-1).outputRetry);
  assert.equal(meter.snapshot().session.main.retries,1);
});

test('Pi distinguishes an exhausted gate reasoning budget from a truly empty response',async()=>{
  let output=192,stopReason='stop';
  const runtime={
    getModel:(provider,id)=>({provider,id,reasoning:false,input:['text'],api:'openai-codex-responses'}),
    completeSimple:async()=>({stopReason,content:[],usage:{input:10,output,cacheRead:0,cacheWrite:0,totalTokens:10+output}}),
  };
  const pi=createPi({deepseek:false,openai:false},undefined,{runtime,selection:target});
  const ask=()=>pi.complete({...target,role:'interest',system:'gate',messages:[{role:'user',content:'{}'}],maxTokens:192},
    AbortSignal.timeout(1000));
  await assert.rejects(ask(),err=>err.code==='INCOMPLETE' && err.usage.output===192);
  output=0;
  await assert.rejects(ask(),{code:'EMPTY_RESPONSE'});
  stopReason='length';
  await assert.rejects(ask(),{code:'INCOMPLETE'});
});

test('history comparison separates sessions and settings and stops matching at the first changed block',()=>{
  const prefixes=new HistoryPrefixes();
  const compare=(session,content,tools)=>prefixes.compare(session,target,'system',tools,
    [...content,'tail'].map(content=>({content})));
  assert.equal(compare('a','abc').matched,undefined);
  assert.equal(compare('b','abc').matched,undefined);
  assert.equal(compare('a','axc').matched,1);
  assert.ok(compare('a','axc','initial').settingsChanged);
  assert.equal(compare('a','axc','initial').matched,3);
  for(const request of [{role:'web'},{role:'main',imageSha256:'a'.repeat(64)},{role:'main',drawing:Buffer.from('abc')}]){
    assert.equal(codexHistory({...request,cacheSessionId:'test',content:'x'.repeat(50000),historyLayout:{past:1,linked:0}}),undefined);
  }
});


test('the real Pi JSONL and Codex transport preserve history blocks and isolate one-off references',
  {timeout:20000},async t=>{
  const {provider,selection,requests}=await offlineCodex(t);
  const meter=new UsageMeter();
  const router=new ModelRouter(cfg,'deepseek',{'openai-codex':provider},e=>meter.record(e),selection);
  const h=history('main');
  for(const m of [row('a','first'),row('b','second',{replyToId:'0'})]){
    h.append(m);
    const result=await router.ask('main',{kind:'direct',triggers:[m],mainHistory:h},AbortSignal.timeout(5000));
    assert.equal(JSON.parse(result.text).text,'ok');
  }
  const calls=requests().map(r=>r.messages.map(text=>JSON.parse(text)));
  assert.equal(calls.length,2);
  const [first,second]=calls;
  assert.ok(first.length>1);
  assert.deepEqual(first.slice(0,-1),second.slice(0,-1));
  assert.deepEqual(second.at(-1).triggerIds,['b']);
  assert.equal(second.at(-1).linkedHistory[0].id,'0');
  assert.equal(meter.snapshot().recent[0].historyPrefix.matched,first.length-1);
});

test('native Main tools preserve the prefix across mood changes and narrow the grant for follow-up and feedback',
  {timeout:20000},async t=>{
  const {provider,selection,requests}=await offlineCodex(t);
  const h=history('main'), meter=new UsageMeter();
  const router=new ModelRouter(cfg,'deepseek',{'openai-codex':provider},e=>meter.record(e),selection);
  const main=async (id,extra={})=>{
    const m=row(id,'请确认情况',{explicit:true});
    h.append(m);
    await router.ask('main',{
      kind:'direct',triggers:[m],mainHistory:h,voiceEnabled:true,researchEnabled:true,scheduleEnabled:true,
      drawEnabled:true,drawOptions:[{source:0,reference:'none'}],stickerEnabled:true,...extra,
    },AbortSignal.timeout(5000));
  };
  await main('start');
  const ambient=[{id:'ambient',userId:'bob',text:'临时背景'}];
  await main('expanded',{stickerMoods:['开心','疑惑'],recentAmbient:ambient});
  await main('ready');
  const [a,b,c]=requests().map(r=>({...r,parts:r.messages.map(m=>JSON.parse(m))}));
  assert.ok(a.system);
  assert.equal(a.declarations,b.declarations);
  assert.equal(b.declarations,c.declarations);
  assert.ok(a.parts.length>1);
  const names=call=>call.tools;
  for(const name of ['reply_sticker','schedule_create','schedule_list','web_research','draw','reply_voice'])
    assert.ok(names(a).includes(name),name);
  assert.deepEqual(a.tools,b.tools);
  assert.deepEqual(b.tools,c.tools);
  assert.equal(a.parts.at(-1).stickerMoods,undefined);
  assert.deepEqual(b.parts.at(-1).stickerMoods,['开心','疑惑']);
  assert.deepEqual(b.parts.at(-1).recentAmbient,ambient);
  assert.doesNotMatch(JSON.stringify(b.parts.slice(0,-1)),/临时背景/);
  assert.doesNotMatch(JSON.stringify(c.parts),/临时背景/);
  assert.equal(c.parts.at(-1).stickerMoods,undefined);
  assert.equal(meter.snapshot().recent[0].historyPrefix.matched,b.parts.length-1);
  assert.equal(meter.snapshot().recent[1].historyPrefix.matched,a.parts.length-1);
  const followUp={followUp:true,scheduleEnabled:false,drawEnabled:false,drawOptions:undefined,stickerMoods:['开心']};
  await main('follow',followUp);
  await main('feedback',{...followUp,toolFeedback:{name:'history_exact',data:{items:[]}}});
  const calls=requests().map(r=>({...r,parts:r.messages.map(m=>JSON.parse(m))}));
  assert.equal(calls.length,5);
  for(const call of calls) assert.equal(call.system,a.system);
  assert.deepEqual(names(calls[3]),['reply_sticker','web_research']);
  assert.deepEqual(calls[3].parts.at(-1).stickerMoods,['开心']);
  assert.equal(calls[4].parts.at(-1).stickerMoods,undefined);
  assert.deepEqual(names(calls[4]),[]);
  assert.equal(calls[3].parts.at(-1).voiceReply,undefined);
  assert.equal(calls[4].parts.at(-1).toolFeedback.name,'history_exact');
  // Tool visibility changed. Confirm the history still preceded these tools
  // without inferring a server cache hit from local equality.
  assert.ok(meter.snapshot().recent[0].historyPrefix.settingsChanged);
  assert.ok(meter.snapshot().recent[0].historyPrefix.toolsChanged);
  assert.equal(meter.snapshot().session.main.cacheRead,0);
});

test('a Codex text block paired with a native sticker call survives JSONL as a single validated caption',
  {timeout:20000},async t=>{
  const {provider,selection}=await offlineCodex(t);
  const router=new ModelRouter(cfg,'deepseek',{'openai-codex':provider},undefined,selection);
  const m=row('s','mixed-sticker-fixture',{explicit:true});
  const h=new GateHistory('main');
  h.append(m);
  const context={kind:'direct',triggers:[m],mainHistory:h,stickerEnabled:true};
  const signal=AbortSignal.timeout(10000);
  const {answer}=await router.ask('main',context,signal);
  assert.equal(answer.text,'');
  assert.equal(answer.tool.name,'reply_sticker');
  const sent=[];
  const result=await answer.tool.invoke({groupId:m.groupId,triggers:[m],signal,allowed:()=>true,host:{
    phase:'initial',turn:{context},stickers:{pick:async()=>({
      data:Buffer.from('fixture'),digest:'d'.repeat(64),description:'无语',valid:()=>true,delivered(){},
    })}, send:async segments=>sent.push(segments),
  }});
  assert.equal(result.kind,'handled');
  assert.deepEqual(sent.map(segments=>segments.map(s=>s.type==='text' ? s.text : s.type)),[['真的服了🤦‍♂️','image']]);
});

test('gate history prefixes survive switching authors, memory eligibility and new file attachments',async()=>{
  const {router,calls,meter}=setup();
  const h=new GateHistory('interest');
  for(let n=0;n<120;n++) h.append(row(n,'今晚的讨论会还在原来的教室吗？'));
  for(let n=0;n<10;n++){
    const current=row(n+120,'今天的活动呢？',{userId:'member'+n%2,
      attachments:n%3===2?[{id:'file',kind:'file'}]:[]});
    h.append(current);
    await router.ask('interest',{kind:'batch',triggers:[current],gateHistory:h,
      profileEnabled:true,detailEnabled:true,ragEnabled:n%2===1},AbortSignal.timeout(1000));
  }
  assert.equal(calls.length,10);
  const {session,recent}=meter.snapshot();
  assert.equal(session.interest.prefixChanges,0);
  assert.equal(session.interest.prefixChecks,9);
  for(const {historyPrefix:prefix} of recent.slice(0,-1)){
    assert.ok(prefix.blocks>0);
    assert.equal(prefix.matched,prefix.blocks);
  }
});

test('Astra declares only current tools after the same stable history on the real Codex wire', {timeout:20000}, async t=>{
  const {provider,selection,requests}=await offlineCodex(t,'gpt-6.3-astra');
  const h=new GateHistory('main'),meter=new UsageMeter();
  const router=new ModelRouter(cfg,'deepseek',{'openai-codex':provider},e=>meter.record(e),selection);
  for(let n=0;n<140;n++)h.append(row(n,'最近在阳台上种了两盆新的小植物。'));
  const m=row('question','可以帮我整理一下吗？',{mentionedBot:true});
  h.append(m);
  const base={kind:'direct',triggers:[m],mainHistory:h,historyEnabled:true,profileEnabled:true,
    voiceEnabled:true,stickerEnabled:true,drawEnabled:true,drawOptions:[{source:0,reference:'none'}]};
  const query=extra=>router.ask('main',{...base,...extra},AbortSignal.timeout(5000));
  const first=await query({profile:'旧偏好',documentEnabled:true,scheduleEnabled:true});
  const second=await query({profile:'新偏好',scheduleEnabled:false,documentEnabled:false,voiceEnabled:false,
    evidence:[{text:'仅限本轮',sourceIds:['a']}],recentAmbient:[{id:'aux',userId:'bob',text:'旁白'}]});
  const third=await query({toolFeedback:{name:'history_exact',data:{items:[]}},followUp:true});
  assert.equal(first.answer.tool.name,'reply_voice');
  assert.equal(second.answer.text,'ok');
  assert.equal(third.answer.text,'ok');
  const [a,b,c]=requests();
  assert.ok(a.messages.length>=3);
  assert.ok(a.tailTools && b.tailTools);
  assert.equal(a.historyHead,b.historyHead);
  assert.equal(b.historyHead,c.historyHead);
  assert.ok(a.tools.includes('document_create') && a.tools.includes('schedule_create') && a.tools.includes('reply_voice'));
  assert.ok(!b.tools.includes('document_create') && !b.tools.includes('schedule_create') && !b.tools.includes('reply_voice'));
  assert.deepEqual(c.tools,[]);
  assert.equal(a.id,b.id);
  assert.equal(b.id,c.id);
  assert.doesNotMatch(b.messages.slice(0,-1).join(''),/旧偏好|新偏好|仅限本轮|旁白/);
  assert.match(b.messages.at(-1),/新偏好/);
  const {session,recent}=meter.snapshot();
  for(const sample of recent.slice(0,2)){
    assert.equal(sample.historyPrefix.toolsChanged,true);
    assert.equal(sample.historyPrefix.matched,sample.historyPrefix.blocks);
    assert.ok(sample.historyPrefix.blocks>0);
  }
  assert.equal(session.main.prefixResets,0);
  assert.equal(session.main.prefixToolChanges,2);
  assert.equal(session.main.prefixHeadChanges,0);
  assert.equal(session.main.prefixTailChanges,2);
  assert.equal(session.main.prefixFirst,1);
  assert.equal(session.main.cacheRead,0,'matching local blocks is not a remote cache hit');
});

test('real Codex prefixes survive private follow-ups and schedule management without reusing grants', {timeout:20000}, async t=>{
  const {provider,selection,requests}=await offlineCodex(t,'gpt-6.3-astra');
  const events=[];
  const router=new ModelRouter(cfg,'deepseek',{'openai-codex':provider},e=>events.push(e),selection);
  const h=new GateHistory('main');
  const privateMessage=(id,text)=>row(id,text,{groupId:'qq:123:friend:fixture',explicit:true});
  for(let i=0;i<145;i++)h.append(privateMessage(i,'讨论了几种图书的整理方式和图书馆位置。'));
  const m=privateMessage('live','取消我的提醒');
  h.append(m);
  const ask=extra=>router.ask('main',{kind:'direct',triggers:[m],mainHistory:h,
    profileEnabled:true,detailEnabled:true,...extra},AbortSignal.timeout(5000));
  const direct={privateTurn:{canDefer:true,threshold:5},scheduleEnabled:true};
  await ask(direct);
  await ask({...direct,followUp:true,toolFeedback:{name:'document_read',data:{status:'unavailable'}}});
  await ask({scheduleEnabled:true,scheduleFeedback:{action:'list',purpose:'cancel',entries:[]}});
  await ask({scheduleFeedback:{action:'cancel',message:'已取消'}});
  await ask(direct);
  const calls=requests();
  assert.equal(calls.length,5);
  assert.equal(new Set(calls.map(r=>r.historyHead)).size,1);
  assert.equal(new Set(calls.map(r=>r.id)).size,1);
  assert.deepEqual(calls.map(r=>r.tools),[['schedule_create','schedule_list'],[],['schedule_cancel'],[],['schedule_create','schedule_list']]);
  const tails=calls.map(r=>JSON.parse(r.messages.at(-1)));
  assert.deepEqual(tails.map(t=>!!t.privateTurn),[true,false,false,false,true]);
  assert.deepEqual(tails.map(t=>t.scheduleFeedback?.action),[undefined,undefined,'list','cancel',undefined]);
  for(const {historyPrefix:p} of events.slice(1)){
    assert.ok(p.blocks>0);
    assert.equal(p.matched,p.blocks);
    assert.ok(!p.instructionsChanged);
  }
});

test('real Codex stream preserves explicit zero reasoning and distinguishes a missing counter',async t=>{
  const {provider,selection}=await offlineCodex(t);
  const events=[];
  const router=new ModelRouter(cfg,'deepseek',{'openai-codex':provider},e=>events.push(e),selection);
  for(const text of ['explicit-zero-reasoning','missing-counter']) {
    await router.ask('main',{kind:'direct',triggers:[row(text,text)]},AbortSignal.timeout(5000));
  }
  assert.deepEqual(events.map(e=>e.usage.reasoningTokens),[0,undefined]);
});

for (const role of ['main','interest']) test(role+' keeps cached blocks stable after a late caption and a restart',async()=>{
  const {router,calls}=setup();
  let h=new GateHistory(role);
  const photo=row('photo','原图',{attachments:[{kind:'image',id:'a'},{kind:'image',id:'b'}]});
  h.append(photo);
  for (let i=0;i<50;i++) h.append(row(i,'long enough for stable prefixes '.repeat(10)));
  async function turn(id) {
    const m=row(id,'test');
    h.append(m);
    await router.ask(role,{kind:role==='main'?'direct':'batch',triggers:[m],mainHistory:h,gateHistory:h},
      AbortSignal.timeout(2000));
    return calls.at(-1).parts;
  }
  const before=await turn('first');
  assert.ok(before.length>=2);
  assert.equal(before[0].messages[0].id,'photo');
  photo.attachments[1].description='补上的蓝色帽子';
  h.refresh(photo);
  for (const id of ['next','restored']) {
    if (id==='restored') h=new GateHistory(role,h.snapshot());
    const after=await turn(id);
    assert.deepEqual(after.slice(0,before.length-1),before.slice(0,-1));
    assert.deepEqual(after.at(-1).mediaUpdates,[{id:'photo',captions:[{index:2,description:'补上的蓝色帽子'}]}]);
    assert.equal(JSON.stringify(after).split('补上的蓝色帽子').length,2);
  }
  h.withdraw(photo.groupId,photo.id);
  assert.doesNotMatch(JSON.stringify(await turn('clean')),/补上的蓝色帽子|mediaUpdates/);
  assert.doesNotMatch(JSON.stringify(h.snapshot()),/补上的蓝色帽子/);
});

test('Codex SSE separates status text from gate and main JSON and keeps the real validator strict',
  {timeout:25000},async t=>{
  for (const [model,role,marker] of [['gpt-6-luna','interest','gate'],['gpt-6.3-astra','main','main']]) {
    const {provider,selection,requests}=await offlineCodex(t,model);
    const router=new ModelRouter({...cfg,outputRetries:1,gateOutputRetries:1},'deepseek',{'openai-codex':provider},undefined,selection);
    const ask=mode=>{
      const h=new GateHistory(role),m=row(mode,'pot-stage-'+marker+'-'+mode);
      h.append(m);
      return router.ask(role,{kind:'batch',triggers:[m],[role==='main'?'mainHistory':'gateHistory']:h},AbortSignal.timeout(5000));
    };
    for (const mode of ['single','mixed']) {
      const result=await ask(mode);
      if(role==='interest')assert.equal(result.decision.reply,true);
      else assert.equal(result.answer.text,'verified');
    }
    assert.equal(requests().length,2);
    await assert.rejects(ask('broken'),{code:role==='main'?'INVALID_MAIN_JSON':'INVALID_MODEL_OUTPUT'});
    assert.equal(requests().length,4);
    await assert.rejects(ask('progress'),{code:'EMPTY_RESPONSE'});
    assert.equal(requests().length,6);
  }
});

test('nonempty gate truncation records its comparison, empty truncation does not advance it', {timeout:20000},async t=>{
  const {provider,selection}=await offlineCodex(t);
  for (const mode of ['partial','empty']) {
    const h=history('interest'),meter=new UsageMeter(),events=[];
    const router=new ModelRouter({...cfg,gateOutputRetries:1},'deepseek',{'openai-codex':provider},
      e=>{events.push(e);meter.record(e);},selection);
    const m=row('current','pot-stage-gate-'+mode);
    h.append(m);
    const result=await router.ask('interest',{kind:'batch',triggers:[m],gateHistory:h},AbortSignal.timeout(5000));
    assert.equal(result.decision.reply,true);
    assert.deepEqual(events.map(e=>e.failureCode),['INCOMPLETE',undefined]);
    const totals=meter.snapshot().session.interest;
    assert.equal(totals.prefixFirst,1);
    assert.ok(events[1].historyPrefix.blocks>0);
    assert.equal(totals.totalTokens,210);
    if (mode==='partial') {
      assert.equal(events[0].historyPrefix.matched,undefined);
      assert.equal(events[1].historyPrefix.matched,events[0].historyPrefix.blocks);
      assert.equal(totals.prefixChecks,1);
    } else {
      assert.equal(events[0].historyPrefix,undefined);
      assert.equal(events[1].historyPrefix.matched,undefined);
      assert.equal(totals.prefixChecks,0);
    }
  }
});

test('short Codex requests identify head tools and stay outside segmented prefix comparisons',{timeout:15000},async t=>{
  const {provider,selection,requests}=await offlineCodex(t,'gpt-6.3-astra');
  const meter=new UsageMeter(),events=[];
  const router=new ModelRouter(cfg,'deepseek',{'openai-codex':provider},e=>{events.push(e);meter.record(e);},selection);
  const h=new GateHistory('main');
  const m=row('short','提醒我',{explicit:true});
  h.append(row('first','short history'));h.append(m);
  const ask=extra=>router.ask('main',{kind:'direct',triggers:[m],mainHistory:h,
    scheduleEnabled:true,...extra},AbortSignal.timeout(5000));
  await ask({});
  await ask({followUp:true,toolFeedback:{name:'document_read',data:{status:'unavailable'}}});
  const [a,b]=requests();
  assert.equal(a.firstUser,a.lastUser);
  assert.ok(a.toolAt>=0 && a.toolAt<a.firstUser);
  assert.equal(a.tailTools,false);
  assert.equal(b.toolAt,-1);
  assert.notEqual(a.historyHead,b.historyHead);
  const {session,recent}=meter.snapshot();
  assert.equal(session.main.singleCalls,2);
  assert.equal(session.main.singleToolChanges,1);
  assert.equal(session.main.prefixChecks+session.main.prefixFirst+session.main.prefixResets,0);
  assert.equal(session.main.singleUncached,session.main.uncached);
  const [second,first]=recent.map(r=>r.historyPrefix);
  assert.equal(first.sessionTag,second.sessionTag);
  assert.notEqual(first.sessionTag,a.id);
  assert.equal(first.phase,'initial');
  assert.equal(second.phase,'feedback');
  assert.equal(second.firstDifference,'headTools');
  assert.deepEqual(events.at(-1).historyPrefix.removed,['schedule_create','schedule_list']);
  assert.deepEqual(second.removed,['创建定时任务','查询定时任务']);
  assert.doesNotMatch(JSON.stringify(recent),/schedule_create|schedule_list/);
  assert.doesNotMatch(JSON.stringify(session),/sessionTag|short history|schedule_create/);
});

test('gate projection compresses only older wire rows and keeps IDs, flags and live trigger JSON intact',async()=>{
  const h=new GateHistory('interest'),{router,calls}=setup();
  h.append(row('p','original',{senderName:'用户A'}));
  h.append(row('q','quoted',{replyToId:'p',isSelf:true,attachments:[{kind:'image',id:'asset',description:'猫'}]}));
  const m=row('now','live',{mentionedBot:true});
  h.append(m);
  const before=h.snapshot();
  await router.ask('interest',{kind:'batch',triggers:[m],gateHistory:h},AbortSignal.timeout(5000));
  const {messages,triggerIds}=calls[0].parts[0];
  assert.deepEqual(messages[0].m,['a',1700000000,'original','用户A']);
  assert.equal(messages[1].id,'q');
  assert.equal(messages[1].replyToId,'p');
  assert.equal(messages[1].isSelf,true);
  assert.equal(messages[1].attachments[0].description,'猫');
  assert.equal(messages[2].text,'live');
  assert.equal(messages[2].m,undefined);
  assert.deepEqual(triggerIds,['now']);
  assert.match(calls[0].system,/前文 m=/);
  assert.deepEqual(h.snapshot().rows,before.rows);
});

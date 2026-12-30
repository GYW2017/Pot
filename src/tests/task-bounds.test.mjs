import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {TaskAgents} from '../../bin/harness/tasks/agent.js';
import {taskLimits} from '../../bin/harness/tasks/limits.js';
import {taskCatalog} from '../../bin/harness/tasks/catalog.js';
import {toolLoop} from '../../bin/harness/tasks/tool-loop.js';
import {TaskLedger} from '../../bin/harness/tasks/ledger.js';
import {ModelContexts} from '../../bin/admin/model-contexts.js';
import {FeatureSettings} from '../../bin/admin/feature-settings.js';
import {loadConfig} from '../../bin/harness/config.js';
import {Scheduler} from '../../bin/harness/scheduler.js';
import {Harness} from '../../bin/harness/harness.js';
import {ModelRouter} from '../../bin/harness/models.js';
import {toolPolicy} from '../../bin/harness/tool-policy.js';
import {tool} from './tool-fixtures.mjs';
import {answer,gate} from './role-fixtures.mjs';
import {sourceKey} from '../../bin/shared/storage.js';

const cfg=()=>({...loadConfig(new URL('../../config/harness.json',import.meta.url)),directWindowMs:0});
const message=(id,groupId='qq:123:group:test',userId='user')=>({id,groupId,userId,mentionedBot:true,text:'query '+id});
// Remove the workspace only after all per-test SQLite handles are closed.
const workspace=mkdtempSync(join(tmpdir(),'pot-bounds-test-'));
after(()=>rmSync(workspace,{recursive:true,force:true}));
const dir=()=>mkdtempSync(join(workspace,'case-'));
const spec={name:'find',description:'lookup',parameters:{type:'object',properties:{q:{type:'number'}}}};
const tools=[{spec,accepts:args=>Number.isInteger(args.q),invoke:async()=>({data:'fact'})}];
const conn=()=>({discover:async()=>tools,close:async()=>{}});
const type=(open=async()=>conn())=>({id:'demo',provider:'test',description:'test',source:{open},
  timeoutMs:3000,idleMinutes:10,reuse:true,maxSteps:3});
const mission={type:'demo',original:'foo',goal:'foo'};
const noop=()=>{};
const model={mainModelKey:'a',taskModelKey:'b',roleReady:()=>true,
  taskStep:async r=>r.taskSteps.length?{text:'summary'}:tool('find',{q:1})};

test('external pool, ordinary tasks and independent resources preserve same-room exclusion under hot limits',async()=>{
  const s=new Scheduler(noop,1,2),work=Promise.withResolvers(),start=[];
  const add=(room,external=false,resource)=>s.schedule('direct',room,[room],async()=>{
    start.push(room);await work.promise;return 'observed';
  },{external,resource});
  add('a',true);add('b',true);add('c',true);add('a');add('d');add('e');
  add('speech',false,Symbol());
  await tick();
  assert.deepEqual(start,['a','b','d','speech']);
  assert.deepEqual(s.occupancy(true),{running:2,limit:2,waiting:1});
  s.configure(2,1);await tick();
  assert.deepEqual(start,['a','b','d','speech','e']);
  work.resolve();await s.idle();
  assert.equal(start.filter(x=>x==='a').length,2);
  assert.equal(start.length,7);
});

test('private settings migrate, validate and update independently of admission and foreground limits',t=>{
  const root=dir(),file=join(root,'harness.json'),config=cfg();
  writeFileSync(file,JSON.stringify({untouched:42}));
  const store=new FeatureSettings(root,config,noop);
  const {version,values}=store.snapshot().background;
  assert.deepEqual([values.parallel,values.external,values.media,values.maxJobs,values.maxPerGroup],[2,2,2,8,3]);
  const save=extra=>store.save({key:'background',version,values:{...values,...extra}});
  assert.throws(()=>save({external:99}));
  save({parallel:5,external:3,media:1,maxJobs:12,maxWaiting:2});
  assert.equal(config.background.parallel,5);
  assert.equal(config.scheduling.parallelGroups,4);
  const disk=JSON.parse(readFileSync(file));
  assert.equal(disk.untouched,42);
  assert.deepEqual(disk.background,config.background);
  assert.throws(()=>save({maxJobs:4}));
});

test('the worker close barrier waits for a late open to release its actual transport',async()=>{
  const opened=Promise.withResolvers(),enter=Promise.withResolvers();
  const agents=new TaskAgents(toolPolicy.parse({}),model,[type(()=>{enter.resolve();return opened.promise;})],{});
  const controller=new AbortController();
  const run=agents.run('task.demo',message('1'),controller.signal,async()=>assert.fail('cancelled'));
  await enter.promise;
  controller.abort();
  await assert.rejects(run,{name:'AbortError'});
  let done=false,closed=0;
  const waiting=agents.closed().then(()=>{done=true;});
  await tick();
  assert.equal(done,false);
  opened.resolve({...conn(),close:async()=>{closed++;}});
  await waiting;
  assert.equal(closed,1);
  assert.equal(agents.connections,0);
});

test('reusable connections are evicted by service budget and rotate context with connection or summary generation',async()=>{
  let open=0,peak=0,opens=0,remote;
  const views=[];
  const limits=taskLimits.parse({connections:2,perService:1,reuseTurns:2});
  const task=type(async()=>{
    opens++;peak=Math.max(peak,++open);
    return remote={...conn(),closed:false,close:async()=>{await tick();open--;}};
  });
  const agents=new TaskAgents(toolPolicy.parse({}),{...model,taskStep:async r=>{
    if (!r.taskSteps.length) views.push([r.cacheSessionId,JSON.parse(r.content).previous]);
    return model.taskStep(r);
  }},[task],{},limits);
  const run=(user,i)=>agents.run('task.demo',message(String(i),'room',user),AbortSignal.timeout(3000),
    (signal,exec)=>exec.perform(mission,[String(i)],signal,noop,()=>true));
  try {
    await run('a',1);remote.closed=true;await run('a',2);
    assert.notEqual(views[0][0],views[1][0]);
    assert.equal(views[1][1],undefined);
    await run('a',3);await run('a',4);
    assert.equal(views[2][1],'summary');
    assert.equal(views[3][1],undefined);
    assert.notEqual(views[2][0],views[3][0]);
    for(let i=0;i<10;i++)await run('b'+i,i);
    assert.equal(peak,1);assert.equal(opens,13);
  } finally {agents.clear(()=>true);await agents.closed();}
  assert.equal(open,0);
});

test('invalid parameters can be corrected, duplicate calls do not re-execute, unknown outcomes end execution',async()=>{
  const effects=[],errors=[];
  const actions=[tool('find',{q:'bad'}),tool('find',{q:1}),tool('find',{q:1}),tool('find',{q:2}),{text:'partial'}];
  const result=await toolLoop({taskStep:async r=>{
    errors.push(r.taskSteps.at(-1)?.isError);
    if (actions.length===1) assert.equal(r.tools,undefined);
    return actions.shift();
  }},'id',mission,undefined,[{...tools[0],invoke:async({q})=>{
    effects.push(q);
    if(q===2)throw Error('do not disclose');
    return {data:'ok'};
  }}],4,AbortSignal.timeout(3000),noop,noop);
  assert.equal(result,'partial');
  assert.deepEqual(effects,[1,2]);
  assert.deepEqual(errors,[undefined,true,false,true,true]);
});

test('an unknown first outcome stops without replay or a summary request',async()=>{
  let inferences=0,calls=0;
  await assert.rejects(toolLoop({taskStep:async()=>{
    inferences++;
    return tool('find',{q:1});
  }},'id',mission,'old summary',[{...tools[0],invoke:async()=>{
    calls++;throw Error('private diagnostics');
  }}],3,AbortSignal.timeout(1000),noop,noop),{code:'TASK_PROVIDER'});
  assert.equal(inferences,1);
  assert.equal(calls,1);
});

test('explicit tool errors permit a corrected call but never authorize a fabricated result',async()=>{
  const steps=[],calls=[];
  const entry={...tools[0],invoke:async({q})=>{
    calls.push(q);
    return q===1 ? {isError:true,data:'not available'} : {data:'fact'};
  }};
  const run=(next,max=3)=>toolLoop({taskStep:async r=>{
    steps.push(r.taskSteps.at(-1)?.isError);
    return !r.taskSteps.length ? tool('find',{q:1}) :
      r.taskSteps.length===1 ? next : {text:'verified'};
  }},'id',mission,undefined,[entry],max,AbortSignal.timeout(1000),noop,noop);
  await assert.rejects(run({text:'invented'}),{code:'TASK_TOOL_ERROR'});
  await assert.rejects(run({text:'unreachable'},1),{code:'TASK_TOOL_ERROR'});
  assert.equal(await run(tool('find',{q:2})),'verified');
  assert.deepEqual(calls,[1,1,1,2]);
  assert.deepEqual(steps,[undefined,true,undefined,undefined,true,false]);
});

test('a broken type is isolated from approved siblings',()=>{
  const valid={description:'lookup',enabled:true,provider:'fake',options:{}};
  const entries=taskCatalog({types:{good:valid,broken:{...valid,provider:'missing'},bad:{...valid,maxSteps:-1}}},
    [{id:'fake',tasks:()=>type().source}]);
  assert.deepEqual(entries.map(t=>t.id),['good']);
});

test('withdrawal of the original Main history contributor removes the protected result across restart',async t=>{
  const root=dir(),contexts=new ModelContexts(root,1);
  contexts.key=randomBytes(32);
  const file=join(root,'tasks.sqlite'),config=cfg();
  const old='long-message-before-the-request';
  let ledger=new TaskLedger(file,contexts);
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req) {
    if(req.role==='interest')return gate(true,'直接请求',false,10);
    if(req.role==='task')return model.taskStep(req);
    const data=JSON.parse(req.content);
    if(data.toolFeedback) {
      assert.match(req.content,/old-only-contribution/);
      return answer('the pending result');
    }
    return data.triggerIds.includes('task') ? tool('delegate_task',{type:'demo',goal:'lookup'}) : answer('ok');
  }}});
  const host=new Harness(config,{models,taskTypes:[type()],ledger,output:{async send(r){
    if(r.sequence===2)throw Error('unconfirmed');
  }}});
  t.after(async()=>{await host.stop();ledger.close();});
  host.receive({...message(old),text:'old-only-contribution'});await host.flush();
  const m=message('task');host.receive(m);await host.flush();
  const id=ledger.list(m)[0].id;
  ledger.close();ledger=new TaskLedger(file,contexts);
  ledger.revoke(m.groupId,[sourceKey(m.groupId,'not-in-request')]);
  assert.equal(ledger.read(m,id),'the pending result');
  ledger.revoke(m.groupId,[sourceKey(m.groupId,old)]);
  assert.equal(ledger.read(m,id),undefined);
});

test('reserved receipts and occupied rooms count against waiting limits without blocking a free room',async()=>{
  const {Delegations}=await import('../../bin/harness/delegations.js');
  const limits=taskLimits.parse({parallel:2,maxJobs:4,maxPerGroup:3,maxWaiting:1});
  const tasks=new Delegations(noop,noop,undefined,undefined,limits);
  const receipt=Promise.withResolvers(),work=Promise.withResolvers(),acknowledged=[],rejected=[];
  const run=(id,group,external=false)=>tasks.submit({message:message(id,group),sourceIds:[id],name:'demo',
    agentKey:external?'task.demo':'web_research',allowed:()=>true,acknowledgement:'ack',
    send:async parts=>{
      const body=parts[0].text;
      if(body==='ack'){acknowledged.push(id);await receipt.promise;}
      else if(body!=='done')rejected.push(id);
    },
    run:async()=>{await work.promise;return [{type:'text',text:'done'}];}},AbortSignal.timeout(5000));
  const started=[run('1','a'),run('2','a'),run('3','b')];
  assert.equal(tasks.accepted,3);
  assert.equal(await run('4','c'),'replied');
  const external=run('5','e',true);
  assert.equal(tasks.accepted,4);
  assert.equal(await run('6','f',true),'replied');
  receipt.resolve();
  await Promise.all([...started,external]);
  await tick();
  assert.equal(tasks.scheduler.occupancy().waiting,1);
  limits.maxWaiting=0;limits.maxJobs=5;
  assert.equal(await run('7','a'),'replied');
  await run('8','f',true);
  assert.deepEqual(acknowledged,['1','2','3','5','8']);
  assert.deepEqual(rejected,['4','6','7']);
  work.resolve();
  await tasks.scheduler.idle();
  assert.equal(tasks.accepted,0);
});

test('queued research pins the concrete Pi provider and model even if the configured alias is unchanged',async t=>{
  const {Research}=await import('../../bin/admin/session/research.js');
  const {toolProviders}=await import('../../bin/admin/tool-providers.js');
  const root=dir();
  const url='https://example.org/guide';
  for (const mode of ['default','alias','direct','direct-other-engine']) {
    const config=cfg(),calls=[],sent=[];
    if (mode==='alias') config.tools.providers.web_research='pi';
    const direct=mode.startsWith('direct');
    const provider={
      async search(){calls.push('search');return [{url,title:'guide'}];},
      async webFetch(){calls.push('fetch');return {url,title:'guide',content:'verified text',truncated:false};},
      async complete(req){
        if(req.role==='interest')return gate(true,'直接请求',false,10);
        if(req.role==='web')return {text:'summary [1]'};
        return JSON.parse(req.content).web?answer('verified'):tool('web_research',{prompt:'node docs',...(direct&&{url})});
      }};
    const models=new ModelRouter(config,'deepseek',{deepseek:provider});
    const {webAgent}=toolProviders(root,config,models,true);
    const web=new Research({record(){}},models,webAgent);
    const hold=Promise.withResolvers(),ack=Promise.withResolvers();
    const host=new Harness(config,{models,...web.forSession(true,()=>true),output:{async send(r){
      sent.push(r.segments[0].text);
      if(r.sequence===1)ack.resolve();
    }}});
    t.after(()=>host.stop());
    const msg={...message(mode),text:'查一下 '+(direct?url:'node docs')};
    host.background.schedule('direct',msg.groupId,[],async()=>{await hold.promise;return 'observed';});
    host.receive(msg);
    const flush=host.flush();
    try {
      await Promise.race([ack.promise,flush.then(()=>assert.fail('expected a receipt'))]);
      assert.equal(calls.length,0);
      if(mode==='direct-other-engine') config.tools.providers.web_research='searxng';
      else models.refreshPi({provider:'deepseek',model:'new',ready:true,reasoning:'none',images:false,search:true},
        {deepseek:{...provider}});
    } finally {hold.resolve();}
    await flush;
    assert.deepEqual(calls,mode==='direct-other-engine'?['fetch']:[],mode);
    assert.equal(sent.length,2,mode);
    assert.match(sent.at(-1),mode==='direct-other-engine'?/verified/:/切换/,mode);
  }
});

test('reused task lineage is linear and revokes descendants without affecting ancestors or another room',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const path=join(dir(),'tasks.sqlite'),ledger=new TaskLedger(path);
  t.after(()=>ledger.close());
  const owner=message('1'),tickets=[];
  for(let i=0;i<6;i++) {
    const id=ledger.begin(owner,'task.demo',[String(i)]);
    if (i) ledger.inherit(id,tickets[i-1]);
    tickets.push(id);
  }
  const other=ledger.begin(message('3','other'),'task.demo',['3']);
  const reader=new DatabaseSync(path,{readOnly:true});
  try {
    assert.equal(reader.prepare('SELECT count(*) AS n FROM task_sources').get().n,12);
  } finally {reader.close();}
  ledger.close();
  assert.ok(ledger.revoke(owner.groupId,[sourceKey(owner.groupId,'3')]));
  assert.deepEqual(tickets.map(id=>ledger.present(id)),[true,true,true,false,false,false]);
  assert.equal(ledger.present(other),true);
});

test('expired summary parents do not make their retained children immune to recalls',t=>{
  t.mock.timers.enable({apis:['Date'],now:1800000000000});
  const path=join(dir(),'tasks.sqlite'),m=message('first'),ledger=new TaskLedger(path);
  t.after(()=>ledger.close());
  const first=ledger.begin(m,'task.demo',['first']);
  t.mock.timers.tick(120000);
  const second=ledger.begin(m,'task.demo',['second']);
  ledger.inherit(second,first);
  ledger.close();
  t.mock.timers.tick(86400000-60000);
  assert.equal(ledger.present(first),false);
  assert.equal(ledger.present(second),true);
  assert.ok(ledger.revoke(m.groupId,[sourceKey(m.groupId,'first')]));
  assert.equal(ledger.present(second),false);
});

test('a topic alone binds a protected result to the original activity without showing source IDs to Main',async t=>{
  const {GroupProfiles}=await import('../../bin/admin/profile-store.js');
  const {memberKey}=await import('../../bin/admin/members.js');
  const root=dir(),m=message('new'),config=cfg(),now=Date.now(),contexts=new ModelContexts(root,1);
  contexts.key=randomBytes(32);
  const path=join(root,'tasks.sqlite'),store=new GroupProfiles(root,m.groupId,6,7);
  const ledger=new TaskLedger(path,contexts),seen=[];
  t.after(()=>{ledger.close();store.close();});
  const old={...m,id:'outside-history',timestamp:now,attachments:[],text:'请问示例软件最近发布了什么版本'};
  const source=sourceKey(m.groupId,old.id);
  store.append(old,undefined,now);
  const work=store.prepare(memberKey(m.groupId,m.userId),now);
  store.commit(work,JSON.stringify({schemaVersion:1,facts:[],summary:[],retired:[],recent:[
    {topic:'版本进展',text:'刚问过软件的发布情况',evidence:[{source:'s1',excerpt:old.text}]}]}),now);
  assert.equal(store.read(m.userId,1,''),undefined);
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    if(req.role==='interest')return gate(true,'直接请求',false,10);
    if(req.role==='task')return model.taskStep(req);
    seen.push(req.content);
    return JSON.parse(req.content).toolFeedback?answer('result'):tool('delegate_task',{type:'demo',goal:'check'});
  }}});
  const host=new Harness(config,{models,taskTypes:[type()],ledger,profileEnabled:()=>true,profiles:{
    available:(_,user)=>store.available(user),
    topics:(_,user,refs)=>store.topics(user,refs),
    get:async(_,user,level,q)=>store.read(user,level,q),
  },output:{async send(r){if(r.sequence===2)throw Error('missing receipt');}}});
  t.after(()=>host.stop());
  host.receive(m);await host.flush();
  assert.deepEqual(JSON.parse(seen[0]).recentTopics,[{ref:'C01',topic:'版本进展'}]);
  assert.ok(seen.every(s=>!s.includes(source) && !s.includes(old.id) && !s.includes(old.text)));
  const id=ledger.list(m)[0].id;
  ledger.close();
  assert.ok(ledger.revoke(m.groupId,[sourceKey(m.groupId,'unrelated')]));
  assert.equal(ledger.read(m,id),'result');
  assert.ok(ledger.revoke(m.groupId,[source]));
  assert.equal(ledger.read(m,id),undefined);
});

test('failed closes retain capacity and cleanup retries never re-run a task',async()=>{
  for(const handshake of [false,true]){
    const limit=taskLimits.parse({connections:1});
    let failures=0,live=0,peak=0,opened=0,ran=0,canClose=false;
    const mock=type(async(signal,own)=>{
      opened++;peak=Math.max(peak,++live);
      const close=async()=>{
        if(!canClose){failures++;throw Error('close refused');}
        live--;
      };
      own(close);
      if(handshake && opened===1)throw Error('handshake failed');
      return {...conn(),close};
    });
    const agents=new TaskAgents(toolPolicy.parse({}),model,[{...mock,reuse:false}],{},limit);
    const run=id=>agents.run('task.demo',message(id),AbortSignal.timeout(5000),async()=>{ran++;});
    if(handshake)await assert.rejects(run('one'),/handshake failed/);
    else await run('one');
    await agents.closed();
    assert.deepEqual([agents.connections,agents.unconfirmedCloses,live,failures],[1,1,1,3]);
    const pending=run('two');
    await tick();
    assert.equal(opened,1);
    canClose=true;
    assert.equal(agents.retryClosing(),1);
    assert.equal(agents.retryClosing(),0);
    await pending;
    await agents.closed();
    assert.deepEqual([agents.connections,agents.unconfirmedCloses,live,peak,ran],[0,0,0,1,handshake?1:2]);
  }
});


test('nested web evidence carries its concrete route and live grant to the last check, plain memory stays independent',async t=>{
  const {Research}=await import('../../bin/admin/session/research.js');
  const {WebAgent}=await import('../../bin/harness/web.js');
  for(const mode of ['policy','route','ok','plain']){
    const config=cfg(),posts=[],attempts=[];
    let service=1,webRuns=0;
    const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
      if(req.role==='interest')return gate(true,'直接请求',false,10);
      const data=JSON.parse(req.content);
      if (!data.followUp)return tool('recall_memory',{});
      if (mode==='plain')return answer('memory only');
      if (!data.web)return tool('web_research',{prompt:'node docs'});
      return answer('from web');
    }}});
    const agent=new WebAgent(()=>{
      const bound=service;
      return {valid:()=>bound===service,search:async()=>[{url:'https://example.org/guide',title:'guide'}],
        fetch:async url=>({url,title:'guide',content:'facts',truncated:false}),
        summarize:async()=>{webRuns++;return 'facts';}};
    });
    const web=new Research({record(){}},models,agent);
    const host=new Harness(config,{models,...web.forSession(true,()=>true),
      profileEnabled:()=>true,profiles:{get:async()=>undefined},
      output:{async send(r,signal,check){
        if(r.sequence===2){
          check();
          attempts.push(r.segments[0].text);
          await tick();
          if(mode==='policy'||mode==='plain')config.tools.disabled=['web_research'];
          if(mode==='route')service++;
          host.agents.refresh();
          check();
        }
        posts.push(r.sequence);
      }}});
    t.after(()=>host.stop());
    host.receive(message('q'));await host.flush();
    assert.equal(webRuns,mode==='plain'?0:1,mode);
    assert.deepEqual(attempts,[mode==='plain'?'memory only':'from web'],mode);
    assert.deepEqual(posts,['ok','plain'].includes(mode)?[1,2]:[1],mode);
  }
});

test('scheduled WebFetch scopes honor web and schedule reuse independently, and recheck the service before delivery',async t=>{
  const {Research}=await import('../../bin/admin/session/research.js');
  const {WebAgent}=await import('../../bin/harness/web.js');
  const config=cfg(),main=[],summary=[],posts=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{
    async search(){return [{url:'https://example.org/guide',title:'guide'}];},
    async webFetch({url}){return {url,title:'guide',content:'facts',truncated:false};},
    async complete(req){
      if(req.role==='web'){summary.push(req.cacheSessionId);return {text:'found'};}
      if(JSON.parse(req.content).web)return answer('verified');
      main.push(req.cacheSessionId);
      return tool('web_research',{prompt:'node docs'});
    }
  }});
  let route=1,revoke=false;
  const agent=new WebAgent(scope=>{
    const selected=route,tools=models.researchTools(scope);
    return {...tools,valid:()=>selected===route && tools.valid()};
  });
  const web=new Research({record(){}},models,agent);
  const host=new Harness(config,{models,...web.forSession(true,()=>true),output:{async send(r,signal,check){
    check();
    if(revoke)route++;
    check();
    posts.push(r.segments[0].text);
  }}});
  t.after(()=>host.stop());
  const run=id=>host.runScheduled({kind:'agent',groupId:message('x').groupId,id,text:'read docs'},AbortSignal.timeout(3000),noop);
  config.tools.reuse={schedule_create:true,web_research:false};
  await run('a');await run('a');await run('b');
  assert.equal(main[0],main[1]);
  assert.notEqual(main[0],main[2]);
  assert.equal(new Set(summary).size,3);
  config.tools.reuse={schedule_create:false,web_research:true};
  await run('a');await run('a');
  assert.notEqual(main[3],main[4]);
  assert.equal(summary[3],summary[4]);
  revoke=true;
  await assert.rejects(run('a'),{code:'QQ_DENIED'});
  assert.equal(summary.length,6);
  assert.ok([...main,...summary].every(id=>typeof id==='string' && id.length>0));
  assert.deepEqual(posts,Array(5).fill('verified'));
});

test('legacy unconfirmed results lack topic provenance and expire on recall in that room only',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const root=dir(),path=join(root,'legacy.sqlite'),contexts=new ModelContexts(root,1);
  contexts.key=randomBytes(32);
  const owner=message('source'),ledger=new TaskLedger(path,contexts);
  t.after(()=>ledger.close());
  const old=ledger.begin(owner,'task.demo',['source']);
  assert.ok(ledger.beforeSend(old,'legacy'));
  ledger.mark(old,'unconfirmed');
  ledger.close();
  const db=new DatabaseSync(path);
  try {db.exec('PRAGMA user_version=1');}finally{db.close();}
  assert.equal(ledger.read(owner,old),'legacy');
  assert.ok(ledger.revoke('elsewhere',[sourceKey('elsewhere','unknown')]));
  assert.equal(ledger.read(owner,old),'legacy');
  assert.ok(ledger.revoke(owner.groupId,[sourceKey(owner.groupId,'unknown')]));
  assert.equal(ledger.read(owner,old),undefined);
});

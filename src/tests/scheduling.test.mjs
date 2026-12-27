import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { loadConfig } from '../../bin/harness/config.js';
import { Harness } from '../../bin/harness/harness.js';
import { ModelRouter } from '../../bin/harness/models.js';
import { GateHistory } from '../../bin/harness/gate-history.js';
import { InMemoryMessages } from '../../bin/harness/services.js';
import { Scheduler } from '../../bin/harness/scheduler.js';
import { answer, gate } from './role-fixtures.mjs';

const defaults = { ...loadConfig(new URL('../../config/harness.json',import.meta.url)), directWindowMs: 0 };
const message=(groupId,id,extra={})=>({groupId,id:String(id),userId:'member',text:'question '+id,...extra});
const direct=(groupId,id)=>message(groupId,id,{mentionedBot:true});

function fixture(settings={},ports={}) {
  const config={...defaults,...settings};
  const sent=[],calls=[],skips=[],tasks=[];
  const provider={async complete({role,content}){
    const data=JSON.parse(content);
    calls.push({role,data});
    return role==='interest'?gate(true,'直接请求'):answer('answer');
  }};
  const models=new ModelRouter(config,'deepseek',{deepseek:provider});
  const host=new Harness(config,{models,output:{async send(reply){sent.push(reply);}},
    onSkip:(...event)=>skips.push(event),onTask:task=>tasks.push(task),...ports});
  return {host,sent,calls,skips,tasks};
}

test('an image blocks only its own conversation, preserving same-room priority and history', async()=>{
  const {host,sent,tasks}=fixture();
  const image=Promise.withResolvers();
  host.receive(direct('A',1),async()=>image.promise);
  await tick();
  host.receive(direct('A',2));
  host.receive(message('A',3,{text:'/status'}));
  host.receive(direct('B',4));
  await tick();
  assert.deepEqual(sent.map(r=>r.replyToId),['4']);
  assert.equal(tasks.filter(t=>t.state==='running'&&t.groupId==='A').length,1);
  image.resolve();
  await host.flush();
  assert.deepEqual(sent.map(r=>r.replyToId),['4','1','3','2']);
});

test('concurrent conversations are bounded and cancellation resolves only the selected task', async()=>{
  const s=new Scheduler(undefined,2);
  const hold=Promise.withResolvers();
  const started=[];
  const submit=(id,run)=>s.schedule('direct',id,[id],async signal=>{
    started.push(id);
    return run(signal);
  });
  const a=submit('a',async()=>{await hold.promise;return 'replied';});
  const b=submit('b',signal=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason))));
  const c=submit('c',async()=>{throw Error('fixture');});
  const d=submit('d',async()=>'replied');
  await tick();
  assert.deepEqual(started,['a','b']);
  assert.equal(s.pendingCount,2);
  s.cancel(d.id);
  assert.equal((await d.done).state,'cancelled');
  s.cancel(b.id);
  assert.equal((await b.done).state,'cancelled');
  assert.equal((await c.done).state,'failed');
  assert.deepEqual(started,['a','b','c']);
  assert.equal(s.busy,true);
  hold.resolve();
  assert.equal((await a.done).outcome,'replied');
  await s.idle();
  assert.equal(s.busy,false);
});

test('queued ordinary windows merge into a single bounded gate call without erasing older messages',async()=>{
  const {host,sent,calls,skips,tasks}=fixture({maxBatch:3});
  const hold=Promise.withResolvers();
  host.scheduler.enqueue('direct','A',[],async()=>{await hold.promise;return 'observed';});
  await tick();
  for(let n=1;n<=8;n++)host.receive(message('A',n));
  const finish=host.flush();
  assert.equal(host.scheduler.pendingCount,1);
  hold.resolve();
  await finish;
  assert.deepEqual(calls.map(c=>c.role),['interest','main']);
  assert.deepEqual(calls[0].data.triggerIds,['6','7','8']);
  assert.equal(calls[0].data.messages.length,8);
  assert.equal(host.messages.get('A','1').text,'question 1');
  assert.equal(skips.reduce((n,[,code,count])=>n+(code==='BATCH_LIMIT'?count:0),0),5);
  assert.equal(tasks.filter(t=>t.kind==='batch'&&t.state==='running').length,1);
  assert.deepEqual(sent[0].sourceIds,['6','7','8']);
});

test('waiting age uses local admission time and expires only old triggers from a merged batch', async t=>{
  t.mock.timers.enable({apis:['Date'],now:100000});
  const {host,calls,skips}=fixture({scheduling:{parallelGroups:1,maxBatchAgeMs:2000}});
  const hold=Promise.withResolvers();
  host.scheduler.enqueue('direct','B',[],async()=>{await hold.promise;return 'observed';});
  await tick();
  host.receive(message('A',1));
  const first=host.flush();
  t.mock.timers.tick(3000);
  host.receive(message('A',2,{timestamp:1}));
  const second=host.flush();
  hold.resolve();
  await Promise.all([first,second]);
  assert.deepEqual(skips,[['A','STALE_BATCH',1]]);
  assert.deepEqual(calls[0].data.triggerIds,['2']);
  assert.deepEqual(calls[0].data.messages.map(m=>m.id),['1','2']);
});

test('overflow saves ordinary and direct inputs before skipping work and never stores command tokens',async()=>{
  const {host,calls,skips}=fixture();
  for(let i=1;i<=32;i++)host.scheduler.enqueue('direct','busy',[String(i)],async()=>'observed');
  assert.equal(host.scheduler.pendingCount,32);
  const fail=()=>assert.fail('overloaded messages cannot start preprocessing');
  assert.equal(host.receive(message('A','a'),fail).status,'overloaded');
  assert.equal(host.receive(direct('A','b'),fail).status,'overloaded');
  assert.equal(host.receive(direct('A','b')).status,'duplicate');
  assert.equal(host.receive(message('A','c',{text:'/draw auth fake-secret'})).status,'overloaded');
  assert.equal(host.messages.get('A','c'),undefined);
  assert.equal(host.gateHistories.get('A').stats().retained,2);
  assert.equal(host.messages.get('A','b').text,'question b');
  assert.equal(skips.length,3);
  await host.flush();
  assert.equal(calls.length,0);
  host.receive(direct('A','d'));
  await host.flush();
  assert.deepEqual(calls[0].data.triggerIds,['d']);
  assert.deepEqual(calls[0].data.messages.map(m=>m.id),['a','b','d']);
  assert.ok(!JSON.stringify(calls).includes('fake-secret'));
});

test('a cancellation just after confirmed delivery cannot turn a reply into a cancelled task',async()=>{
  const scheduler=new Scheduler();
  const sent=Promise.withResolvers();
  const finish=Promise.withResolvers();
  const work=scheduler.schedule('direct','A',['m'],async()=>{
    sent.resolve();
    await finish.promise;
    return 'replied';
  });
  await sent.promise;
  scheduler.cancel(work.id);
  finish.resolve();
  const terminal=await work.done;
  assert.equal(terminal.state,'completed');
  assert.equal(terminal.outcome,'replied');
});

test('one busy group cannot consume every admission slot',async()=>{
  const {host,skips,sent}=fixture();
  const group='ob11:1:group:10';
  for(let i=0;i<16;i++) assert.equal(host.receive(direct(group,i)).status,'queued');
  assert.equal(host.receive(direct(group,16)).status,'overloaded');
  assert.ok(host.messages.get(group,'16'));
  assert.equal(host.receive(direct('ob11:1:group:20',17)).status,'queued');
  await host.flush();
  assert.ok(sent.some(x=>x.replyToId==='17'));
  assert.deepEqual(skips,[[group,'QUEUE_FULL',1]]);
});

test('an unrelated recall rebuilds one clean gate or Main turn, never a delivery or a revoked source',async()=>{
  for(const stage of ['interest','main','sending','source']){
    const group='ob11:1:group:10',started=Promise.withResolvers(),done=Promise.withResolvers(),sent=[],calls=[];
    let blocked=false;
    const hold=async()=>{blocked=true;started.resolve();await done.promise;};
    const models=new ModelRouter(defaults,'deepseek',{deepseek:{async complete(req){
      const data=JSON.parse(req.content);
      if(data.triggerIds[0]==='old')return gate(false,'普通闲聊');
      calls.push(req.content);
      if(!blocked && (stage===req.role || stage==='source'))await hold();
      return req.role==='interest'?gate(true,'直接请求'):answer('ok');
    }}});
    const host=new Harness(defaults,{models,output:{async send(reply){
      sent.push(reply);if(stage==='sending')await hold();
    }}});
    host.receive(message(group,'old',{text:'removed-text',userId:'a'}));await host.flush();
    host.receive(direct(group,'current'));
    await started.promise;
    host.withdraw(group,stage==='source'?'current':'old');
    const previous=calls.length;
    done.resolve();await host.flush();
    assert.equal(sent.length,stage==='source'?0:1,stage);
    assert.equal(calls.length-previous,['interest','main'].includes(stage)?2:0,stage);
    assert.doesNotMatch(calls.slice(previous).join(''),/removed-text/);
    await host.stop();
  }
});

test('a OneBot recall cancels a turn quoting a withdrawn descendant before it can be requeued',async()=>{
  const room='ob11:1:group:10';
  for (const stage of ['interest','main']) for (const field of ['replyToId','quoteSourceId']) for(const depth of [2,3,12]) {
    const started=Promise.withResolvers(),release=Promise.withResolvers();
    const calls=[];
    const models=new ModelRouter(defaults,'deepseek',{deepseek:{async complete(req){
      if (!JSON.parse(req.content).triggerIds.includes('m1')) return gate(false,'普通闲聊');
      calls.push(req.role);
      if (req.role===stage) { started.resolve(); await release.promise; }
      return req.role==='interest' ? gate(true,'直接请求') : answer('should not send');
    }}});
    const {host,tasks,sent}=fixture({},{models});
    try {
      host.receive(message(room,'old'));
      let previous='old';
      for(let i=1;i<depth;i++) {
        const id='child-'+i;
        host.receive(message(room,id,{[i%2 ? 'replyToId' : field]:previous}));
        previous=id;
      }
      await host.flush();
      host.receive({...direct(room,'m1'),[field]:previous});
      await started.promise;
      host.withdraw(room,'old');
      release.resolve();
      await host.flush();
      const states=tasks.filter(task=>task.sourceIds.includes('m1')).map(task=>task.state);
      assert.deepEqual(states,['queued','running','cancelled'],stage+' '+field);
      assert.deepEqual(calls,stage==='interest'?['interest']:['interest','main']);
      assert.equal(sent.length,0);
    } finally {
      release.resolve();
      await host.stop();
    }
  }
});

test('recall walks wrapped and cyclic links, scrubs all timelines and retains host-only links across restore',async t=>{
  const group='ob11:1:group:10',store=new InMemoryMessages(3);
  const root='long-origin-outside-ring',child='long-quote-source-child';
  const gate=new GateHistory('interest'),main=new GateHistory('main');
  for(const m of [message(group,root),message(group,child,{quoteSourceId:root}),
    message(group,'second',{replyToId:child}),message(group,'third',{quoteSourceId:'second'}),
    message(group,'unrelated')]){
    store.append(m);
    for (const h of [gate,main]) h.append({...m,attachments:[]});
  }
  const restored=[gate,main].map((h,i)=>new GateHistory(['interest','main'][i],h.snapshot()));
  const [a,b]=restored;
  const host=new Harness(defaults,{messages:store,gateHistories:new Map([[group,a]]),
    mainHistories:new Map([[group,b]]),
    models:{},output:{async send(){assert.fail();}}});
  assert.ok(!store.get(group,root) && !store.get(group,child));
  host.withdraw(group,root);
  assert.equal(store.get(group,'third'),undefined);
  assert.ok(store.get(group,'unrelated'));
  for (const h of restored) {
    const rows=h.snapshot().rows.map(r=>JSON.parse(r));
    assert.equal(rows.filter(r=>r.withdrawn).length,4);
    assert.equal(rows[4].text,'question unrelated');
    assert.doesNotMatch(JSON.stringify(rows),/quoteSourceId|long-quote-source-child/);
  }
  const loop=new InMemoryMessages(3);
  for (const [id,replyToId] of [['filler',null],['a','c'],['b','a'],['c','b']])
    loop.append(message(group,id,{replyToId}));
  assert.deepEqual(new Set(loop.withdraw(group,'a')),new Set(['a','b','c']));
});

test('live recall and duplicate archive delivery preserve the older digest, unrelated work and file grants',async t=>{
  const {sourceKey}=await import('../../bin/shared/storage.js');
  const room='ob11:1:group:10';
  const base=new GateHistory();
  const snapshot={...base.snapshot(),summary:{covered:10,text:'older, unrelated digest'}};
  const gateHistory=new GateHistory('interest',snapshot);
  const main=new GateHistory('main',{...snapshot,mode:'main'});
  const clear=[],files=[];
  const {host}=fixture({},{
    gateHistories:new Map([[room,gateHistory]]),mainHistories:new Map([[room,main]]),
    documents:{clear:()=>clear.push('all'),withdraw:(_,id)=>files.push(id)},
  });
  const started=Promise.withResolvers(),finish=Promise.withResolvers();
  t.after(async()=>{finish.resolve();await host.stop();});
  const add=(id,extra={})=>{
    const m=message(room,id,{timestamp:Date.now(),attachments:[],...extra});
    host.conversations.append(m);
    main.append(m);
  };
  add('1');
  const work=host.background.schedule('direct',room,['1'],async signal=>{
    started.resolve(signal);
    await finish.promise;
    return 'observed';
  });
  const signal=await started.promise;
  add('2');
  add('3',{replyToId:'2'});
  const sources=['2','3'].map(id=>sourceKey(room,id));
  host.purgeSources(room,sources);
  const after=gateHistory.cacheSessionId;
  host.withdraw(room,'2','member');
  host.purgeSources(room,sources);
  assert.equal(signal.aborted,false);
  assert.deepEqual(clear,[]);
  assert.ok(files.includes('2') && files.includes('3'));
  for (const timeline of [gateHistory,main]) {
    const saved=timeline.snapshot();
    assert.equal(saved.summary?.text,snapshot.summary.text);
    assert.deepEqual(saved.rows.map(row=>!!JSON.parse(row).withdrawn),[false,true,true]);
  }
  assert.equal(gateHistory.cacheSessionId,after);
  finish.resolve();
  await work.done;
});

test('archive replay finds short parent IDs present only as reply or host-only links after restart',async t=>{
  const {sourceKey}=await import('../../bin/shared/storage.js');
  const room='ob11:1:group:10';
  for (const field of ['replyToId','quoteSourceId']) {
    const main=new GateHistory('main');
    const gateHistory=new GateHistory();
    const add=(h,id,extra)=>h.append(message(room,id,{timestamp:Date.now(),attachments:[],...extra}));
    add(main,'11',{[field]:'-10'});
    add(gateHistory,'12',{quoteSourceId:'11'});
    add(main,'13',{replyToId:'12'});
    add(main,'14',{replyToId:'-100'});
    const a=new GateHistory('interest',gateHistory.snapshot());
    const b=new GateHistory('main',main.snapshot());
    const {host}=fixture({},{gateHistories:new Map([[room,a]]),mainHistories:new Map([[room,b]])});
    t.after(()=>host.stop());
    host.purgeSources(room,[sourceKey(room,'-10')]);
    assert.deepEqual(b.snapshot().rows.map(row=>!!JSON.parse(row).withdrawn),[true,true,false],field);
    assert.ok(JSON.parse(a.snapshot().rows[0]).withdrawn);
  }
});

test('a replayed root outside the ring redacts surviving live grandchildren through a restored link',async t=>{
  const {sourceKey}=await import('../../bin/shared/storage.js');
  const group='ob11:1:group:10';
  for (const root of ['10','long-root-outside-memory']) {
    const history=new GateHistory('main');
    const store=new InMemoryMessages(2);
    for (const [id,extra] of [['11',{quoteSourceId:root}],['12',{replyToId:'11'}],['13',{}]]) {
      const m=message(group,id,{timestamp:Date.now(),attachments:[],...extra});
      store.append(m);
      history.append(m);
    }
    const main=new GateHistory('main',history.snapshot());
    const {host}=fixture({},{messages:store,mainHistories:new Map([[group,main]])});
    t.after(()=>host.stop());
    assert.equal(store.get(group,'11'),undefined);
    host.purgeSources(group,[sourceKey(group,root)]);
    assert.equal(store.get(group,'12'),undefined);
    assert.ok(store.get(group,'13'));
    assert.equal(host.receive(message(group,'12')).status,'duplicate');
  }
});

test('an already redacted row survives a restart without invalidating the restored digest twice',async t=>{
  const {sourceKey}=await import('../../bin/shared/storage.js');
  const room='ob11:1:group:10';
  const original=new GateHistory('main');
  original.append(message(room,'7',{timestamp:Date.now(),attachments:[]}));
  original.withdraw(room,'7');
  const snapshot={...original.snapshot(),summary:{covered:42,text:'before this message'}};
  const restored=new GateHistory('main',snapshot);
  const {host}=fixture({},{mainHistories:new Map([[room,restored]])});
  t.after(()=>host.stop());
  host.purgeSources(room,[sourceKey(room,'7')]);
  assert.equal(restored.cacheSessionId,snapshot.session);
  assert.deepEqual(restored.snapshot().summary,snapshot.summary);
});

test('a skipped live gate turn leaves Main untouched, but a genuinely compacted source invalidates its digest',async t=>{
  const {sourceKey}=await import('../../bin/shared/storage.js');
  const room='ob11:1:group:10';
  const snapshot={...new GateHistory('main').snapshot(),summary:{covered:4,text:'old sensitive summary'}};
  const main=new GateHistory('main',snapshot);
  const {host}=fixture({},{mainHistories:new Map([[room,main]])});
  t.after(()=>host.stop());
  host.conversations.append(message(room,'5',{timestamp:Date.now(),attachments:[]}));
  host.purgeSources(room,[sourceKey(room,'5')]);
  host.withdraw(room,'5','member');
  assert.deepEqual(main.snapshot().summary,snapshot.summary);
  assert.equal(main.cacheSessionId,snapshot.session);
  host.purgeSources(room,[sourceKey(room,'2')]);
  assert.equal(main.snapshot().summary,undefined);
  assert.notEqual(main.cacheSessionId,snapshot.session);
});

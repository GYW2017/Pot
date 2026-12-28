import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DrawTokens } from '../../bin/admin/draw-tokens.js';
import { AdminEvents } from '../../bin/admin/events.js';
import { BridgeError } from '../../bin/bridge/protocol.js';
import { loadConfig } from '../../bin/harness/config.js';
import { Harness } from '../../bin/harness/harness.js';
import { DrawingQueues } from '../../bin/harness/drawings.js';
import { directRouter } from './role-fixtures.mjs';

const groupId = 'qq:123:group:G';
const userId = 'alice';
const config = loadConfig(new URL('../../config/harness.json',import.meta.url));
const png = Buffer.from('89504e470d0a1a0a00000000','hex');
const task = {groupId,userId,messageId:'request',prompt:'private-prompt'};

test('long QQ drawings try proactive delivery once and on refusal can be collected only by the same user in the same group, without regenerating', async t=>{
  t.mock.timers.enable({apis:['Date'],now:1800000000000});
  const events=new AdminEvents(), sent=[];
  let jobs=0, fail=false, proactive=0;
  const drawings=new DrawingQueues(config.drawing,{codex:{async generate(){
    ++jobs;
    t.mock.timers.tick(300000);
    return png;
  }}},events.changed,events.drawingIssue);
  const models=directRouter(config);
  let bindings=0;
  const host=new Harness(config,{drawings,models,drawingImages:{
    cachedDrawing:()=> '戴草帽的猫',
    async bindDrawing(message, image){
      ++bindings;
      assert.equal(message.id,'returned');
      assert.equal(image,png);
    },
  },output:{async send(r){
    if(r.proactive) {
      proactive++;
      assert.equal(r.replyToId,undefined);
      assert.equal(r.reference,undefined);
      throw new BridgeError('QQ_SEND_40034105','denied');
    }
    if(fail)throw new BridgeError('QQ_SEND_502','server secret');
    sent.push(r);
    return {id:r.replyToId==='mine'?'returned':'msg'+sent.length};
  }}});
  const send=async(id,text='/draw result',patch={})=>{
    host.receive({id,text,groupId,userId,timestamp:Date.now(),...patch});
    await host.flush();
  };
  await send('first','/draw private-prompt');
  assert.equal(sent.length,1);
  assert.equal(sent[0].sequence,1);
  assert.equal(proactive,1);
  assert.match(events.entries.log.at(-1).text,/QQ_SEND_40034105/);
  assert.doesNotMatch(JSON.stringify(events.entries),/private-prompt|alice|qq:123/);
  await send('other',undefined,{userId:'bob'});
  await send('elsewhere',undefined,{groupId:'qq:123:group:other'});
  assert.ok(sent.slice(1).every(r=>r.segments[0].type==='text'));
  fail=true;
  await send('retry');
  assert.equal(host.gateHistories.size,0);
  assert.equal(host.mainHistories.get(groupId)?.stats().retained ?? 0,0);
  assert.equal(bindings,0);
  assert.match(events.entries.log.at(-1).text,/QQ_SEND_502/);
  assert.doesNotMatch(JSON.stringify(events.entries),/server secret/);
  fail=false;
  await send('mine');
  assert.equal(sent.at(-1).replyToId,'mine');
  assert.deepEqual(sent.at(-1).segments,[{type:'image',data:png}]);
  await send('again');
  assert.equal(sent.at(-1).segments[0].type,'text');
  assert.equal(jobs,1);
  assert.equal(bindings,1);
  for (const map of [host.mainHistories,host.gateHistories]) {
    assert.equal(map.size,1);
    const rows=map.get(groupId).snapshot().rows;
    assert.equal(rows.length,1);
    const reply=JSON.parse(rows[0]);
    assert.ok(reply.isSelf);
    assert.equal(reply.id,'returned');
    assert.equal(reply.replyToId,'mine');
    assert.equal(reply.attachments[0].description,'戴草帽的猫');
    assert.doesNotMatch(rows[0],/private-prompt|\/draw|base64/);
  }
});

test('ambiguous deliveries are never retried automatically and retained images expire or are cleared on revocation',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1800000000000});
  const issues=[];
  const queue=new DrawingQueues(config.drawing,{codex:{generate:async()=>png}},()=>{},e=>issues.push(e));
  let attempts=0;
  const render=async()=>{
    queue.offer(task,()=>true,async()=>{
      attempts++;
      throw new BridgeError('SENSITIVE-API-VALUE','secret');
    }).start();
    await queue.idle();
  };
  await render();
  assert.equal(attempts,1);
  assert.equal(issues[0].code,'DRAW_FAILED');
  assert.equal(issues[0].retained,true);
  assert.doesNotMatch(JSON.stringify(issues),/SENSITIVE|secret|private-prompt/);
  t.mock.timers.tick(3600001);
  assert.equal(await queue.results.retrieve(task,true,assert.fail),false);
  await render();
  queue.cancelGroups(g=>g===groupId);
  assert.equal(await queue.results.retrieve(task,true,assert.fail),false);
  assert.equal(attempts,2);
});

test('named results require current authorization, and failures report stages without provider error text',async()=>{
  const issues=[];
  const provider={async generate(r){if(!r.model)throw new Error('private address');return png;}};
  const queue=new DrawingQueues(config.drawing,{codex:provider,endpoints:new Map([['custom',provider]])},()=>{},e=>issues.push(e));
  queue.offer({...task,model:'custom'},()=>true,async()=>{throw Error('private address');}).start();
  queue.offer(task,()=>true,async image=>{assert.equal(image,undefined);}).start();
  await queue.idle();
  assert.deepEqual(issues.map(i=>i.stage).sort(),['delivery','render']);
  assert.doesNotMatch(JSON.stringify(issues),/private address/);
  assert.equal(await queue.results.retrieve(task,false,assert.fail),false);
  assert.equal(await queue.results.retrieve(task,true,async img=>assert.equal(img,png)),true);
});

test('strong group tokens bind once and five failed guesses throttle only the caller across rooms and restarts',t=>{
  const root=mkdtempSync(join(tmpdir(),'pot-draw-auth-'));
  let store=new DrawTokens(root);
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  t.mock.timers.enable({apis:['Date'],now:1800000000000});
  const token='fixture-credential-only-0123456789abcdef';
  const other='other-credential-only-0123456789abcdef';
  for(const bad of ['a','x'.repeat(64),'abcdefgh'.repeat(5),'abc def'.repeat(8)])assert.throws(()=>store.add(bad));
  assert.ok(store.add(token));
  assert.ok(store.add(other));
  const access=(name,scope=groupId)=>store.forUser({groupId:scope,userId:name},()=>{});
  for(let n=0;n<5;n++)assert.equal(access(userId).register('bad'+n),false);
  assert.equal(access(userId,'qq:123:friend:alice').register(token),false);
  assert.ok(access('bob').register(other));
  store.close();
  store=new DrawTokens(root);
  assert.equal(access(userId,'qq:123:group:B').register(token),false);
  t.mock.timers.tick(600001);
  assert.ok(access(userId).register(token));
  assert.ok(access(userId,'qq:123:group:B').registered());
  assert.equal(access('charlie').register(token),false);
  assert.equal(readFileSync(join(root,'draw-tokens.sqlite')).includes(token),false);
});

test('active drawing results survive unrelated jobs and an unsuccessful manual retrieval renews only that result',async t=>{
  const {DrawingResults}=await import('../../bin/harness/drawing-results.js');
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
  const results=new DrawingResults();
  const person=i=>({groupId:'test',userId:'u'+i,messageId:'m'+i});
  for(let i=0;i<40;i++) results.issue(person(i),'delivery',Error(),Buffer.of(i));
  t.mock.timers.tick(3599999);
  await assert.rejects(results.retrieve(person(0),true,async()=>{throw Error('failed');}),/failed/);
  t.mock.timers.tick(1);
  assert.equal(await results.retrieve(person(1),true,async()=>assert.fail()),false);
  assert.equal(await results.retrieve(person(0),true,async bytes=>assert.deepEqual(bytes,Buffer.of(0))),true);
  assert.equal(await results.retrieve(person(0),true,async()=>assert.fail()),false);
});

test('draw reclaim checks group, model and last-mile policy without consuming a denied result',async t=>{
  const cfg=structuredClone(config),models=directRouter(cfg);
  const drawings=new DrawingQueues(cfg.drawing,{codex:{async generate(){assert.fail('no regeneration');}}});
  const submitted=[],attempted=[];
  const host=new Harness(cfg,{models,drawings,output:{async send(r,signal,guard){
    attempted.push(r.replyToId);
    if (r.replyToId==='late') cfg.tools.disabled=['draw'];
    guard();
    submitted.push(r);
    return {id:'delivered'};
  }}});
  t.after(()=>host.stop());
  drawings.results.issue(task,'delivery',Error(),png);
  const claim=async id=>{
    host.receive({groupId,userId,id,timestamp:Date.now(),text:'/draw result'});
    await host.flush();
  };
  cfg.tools.byGroup[groupId]={deny:['draw']};
  await claim('room');
  delete cfg.tools.byGroup[groupId];
  cfg.tools.byModel[models.mainModelKey]={deny:['draw']};
  await claim('model');
  delete cfg.tools.byModel[models.mainModelKey];
  await claim('late');
  assert.deepEqual(attempted,['late']);
  assert.equal(submitted.length,0);
  cfg.tools.disabled=[];
  await claim('allowed');
  assert.deepEqual(submitted.map(r=>r.segments[0].data),[png]);
});

test('reclaim rechecks the original entry during encoding, including replacement under the same ID',async t=>{
  const cfg=structuredClone(config),models=directRouter(cfg),posts=[],checks=[];
  const drawings=new DrawingQueues(cfg.drawing,{codex:{async generate(){assert.fail();}}});
  const host=new Harness(cfg,{models,drawings,output:{async send(reply,signal,recheck){
    const id=reply.replyToId;
    recheck();
    await Promise.resolve();
    host.withdraw(groupId,id==='mine'?task.messageId:'unrelated');
    if(id==='mine')drawings.results.issue(task,'delivery',Error(),Buffer.from(png));
    checks.push(id);
    recheck();
    posts.push(id);
    return {id:'delivered'};
  }}});
  t.after(()=>host.stop());
  drawings.results.issue(task,'delivery',Error(),png);
  for(const id of ['mine','next']){
    host.receive({groupId,userId,id,text:'/draw result',timestamp:Date.now()});
    await host.flush();
  }
  assert.deepEqual(checks,['mine','next']);
  assert.deepEqual(posts,['next']);
});

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadConfig} from '../../bin/harness/config.js';
import {Harness} from '../../bin/harness/harness.js';
import {ModelRouter} from '../../bin/harness/models.js';
import {ModelContexts} from '../../bin/admin/model-contexts.js';

const cfg={ ...loadConfig(new URL('../../config/harness.json',import.meta.url)), directWindowMs: 0 };
const group='qq:123:group:local';
const other='qq:123:group:other';
const question=(id,text,extra={})=>({id,groupId:group,userId:'alice',text,mentionedBot:true,...extra});
const chat=(id,text,extra={})=>question(id,text,{mentionedBot:false,...extra});
const mainTarget={provider:'openai-codex',model:'primary',ready:true,reasoning:'none',images:true,search:false};

function setup(t,{store,decide,permission=()=>true,directWindowMs=0}={}){
  const sent=[],requests=[];
  const models=new ModelRouter(cfg,'deepseek',{'openai-codex':{async complete(r){
    const data=JSON.parse(r.content);
    requests.push({role:r.role,data,id:r.cacheSessionId,signal:r.signal});
    const value=r.role==='interest' ? await decide?.(data) ?? {g:[data.kind==='direct','被点名',9]} :
      {text:'回复 '+data.triggerIds.at(-1)};
    return {text:JSON.stringify(value)};
  }}},undefined,mainTarget);
  const host=new Harness({...cfg,directWindowMs},{models,gateOnly:g=>permission(g)?undefined:'read-only',
    openHistory:store?.open.bind(store),output:{async send(reply){sent.push(reply);}}});
  t.after(()=>host.stop());
  const turn=async(...rows)=>{for(const r of rows)host.receive(r);await host.flush();};
  return {host,turn,requests,sent,models};
}

test('merged @ uses only the two conversation histories, with originals separated from triggers',async t=>{
  const {turn,requests}=setup(t,{directWindowMs:3000});
  await turn(chat('background','周六下午三点聚会'));
  await turn(chat('change','不对，改在周日',{userId:'bob',replyToId:'background'}));
  await turn(chat('elsewhere','另一个群',{groupId:other}));
  await turn(question('start','刚才说的是',{replyToId:'change'}),chat('end','几点来着？'));
  assert.deepEqual(requests.map(r=>r.role),['interest','interest','interest','interest','main']);
  const {data}=requests.at(-1);
  assert.deepEqual(data.triggerIds,['start','end']);
  assert.deepEqual(data.messages.map(r=>r.id),['start','end']);
  assert.deepEqual(data.linkedContext.map(r=>[r.userId,r.id,r.text]),
    [['alice','background','周六下午三点聚会'],['bob','change','不对，改在周日']]);
  assert.equal(data.linkedContext[1].replyToId,'background');
  assert.doesNotMatch(JSON.stringify(data),/另一个群/);
});

test('related IDs outside the visible prefix cannot supply evidence, grant lookups or duplicate a row',async t=>{
  const {turn,requests}=setup(t,{decide:data=>data.kind==='direct'?
    {g:[true,'直接请求',8],related:['old','old','unknown','foreign'],needRag:true,imageQuery:{source:1,images:'all'}}:
    {reply:false}});
  await turn(chat('old','这是个很早的例子',{timestamp:Date.now()-20*60000}));
  await turn(chat('foreign','其他群的例子',{groupId:other}));
  await turn(question('ask','还记得那个例子吗'));
  assert.deepEqual(requests.at(-1).data.linkedContext.map(m=>m.id),['old']);
  assert.equal(requests.at(-1).data.recentAmbient,undefined);
  assert.deepEqual(requests.map(r=>r.role),['interest','interest','interest','main']);
});

test('a restored gate can supply skipped originals without storing them in Main or allocating an analysis session',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'pot-mention-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const store=new ModelContexts(dir,7);
  const a=setup(t,{store});
  await a.turn(question('first','在吗'));
  await a.turn(chat('note','后天开会'));
  await a.host.stop();
  await store.flush();
  const restored=new ModelContexts(dir,7);
  const b=setup(t,{store:restored});
  await b.turn(question('again','那我什么时候去'));
  assert.deepEqual(b.requests.map(r=>r.role),['interest','main']);
  assert.deepEqual(b.requests.map(r=>r.id),a.requests.slice(0,2).map(r=>r.id));
  const data=b.requests[1].data;
  assert.equal(data.messages.at(-2).text,'回复 first');
  assert.deepEqual(data.recentAmbient.map(r=>r.text),['后天开会']);
  assert.doesNotMatch(JSON.stringify(b.host.mainHistories.get(group).snapshot()),/后天开会/);
  await b.host.stop();
  restored.forget(group);
  await restored.flush();
  const reset=new ModelContexts(dir,7);
  for(const role of ['interest','main']){
    const clean=reset.open(group,role);
    assert.ok(!b.requests.some(r=>r.id===clean.cacheSessionId));
    assert.equal(clean.stats().retained,0);
  }
});

test('read-only and revoked mentions cannot start Main, including while a decision is in flight',{timeout:3000},async t=>{
  const wait=Promise.withResolvers(),started=Promise.withResolvers();
  let permit=false;
  const {host,turn,requests,sent}=setup(t,{permission:()=>permit,decide:data=>{
    if(data.triggerIds[0]==='ask'){started.resolve();return wait.promise;}
    return {reply:true,reason:'直接请求'};
  }});
  await turn(question('read','只读'));
  permit=true;
  host.receive(question('ask','查一查'));
  await started.promise;
  permit=false;
  host.cancelGroups(()=>true);
  wait.resolve({reply:true,reason:'直接请求'});
  await host.flush();
  assert.deepEqual(requests.map(r=>r.role),['interest','interest']);
  assert.equal(sent.length,0);
  assert.ok(requests.at(-1).signal.aborted);
});

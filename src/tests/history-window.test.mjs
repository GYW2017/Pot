import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../../bin/harness/config.js';
import { configSchema, messageSchema } from '../../bin/harness/contracts.js';
import { buildContext } from '../../bin/harness/agents.js';
import { GateHistory, shortId } from '../../bin/harness/gate-history.js';
import { mediaMaxAge } from '../../bin/bridge/protocol.js';

const groupId = 'qq:123:group:test';
const config = loadConfig(new URL('../../config/harness.json', import.meta.url));
const make = (id,text,extra={}) => messageSchema.parse({
  groupId, id:String(id), userId:'speaker', text, timestamp:1730000000000, ...extra,
});
const window = {kib:8,keep:10};
const prepare = (h,m,view=window) => h.prepare('stable','direct',[m],256000,512,{},view);
function populate(h,n=220) {
  for (let i=0;i<n;i++) h.append(make(i, 'discussion ' + i + ' about a trip to the observatory'));
}

test('bounded requests keep an exact prefix between rotations without changing the stored conversation',()=>{
  const h=new GateHistory('main');
  populate(h);
  const a=make('a','first');
  h.append(a);
  const saved=h.snapshot();
  const full=prepare(h,a,{...window,kib:0});
  const first=prepare(h,a);
  const data=JSON.parse(first.content);
  const size=Buffer.byteLength(first.content);
  assert.ok(size < Buffer.byteLength(full.content)/2);
  assert.equal(data.historySummary.covered+data.messages.length,221);
  assert.ok(data.messages.length>=11);
  assert.equal(data.messages.at(-1).text,'first');
  assert.equal(first.compaction,undefined);
  first.record({input:1234,cacheRead:4096,output:4});
  assert.equal(h.stats().inputTokens,5330);
  assert.equal(h.stats().omitted,data.historySummary.covered);
  assert.equal(h.stats().summarized,0);
  assert.deepEqual(h.snapshot(),saved);
  const b=make('b','second');
  h.append(b);
  const next=prepare(h,b);
  assert.ok(next.content.startsWith(first.content.split('],"kind":')[0]));
  const reopened=new GateHistory('main',saved);
  reopened.append(b);
  assert.equal(prepare(reopened,b).content,next.content);
  assert.equal(reopened.cacheSessionId,h.cacheSessionId);
});

test('a short view preserves explicit quotes, current image sources and complete triggers without crossing arrival cutoffs',()=>{
  const h=new GateHistory();
  const quote=make('long-explicit-quote-id','same room quoted');
  const picture=make('picture','photo',{attachments:[{kind:'image/png',id:'pic',description:'red train'}]});
  h.append(quote);h.append(picture);
  populate(h);
  const question=make('q','问题'.repeat(1000),{replyToId:quote.id});
  h.append(question);
  const another=make('next','second trigger');
  h.append(another);
  h.append(make('later','must never be visible'));
  const ctx=buildContext({...config,historyWindowKiB:{...config.historyWindowKiB,main:8}},'main',{
    kind:'batch',mainHistory:h,triggers:[question,another],imageOptions:[{messageId:'picture',source:1,count:1,from:'recent'}],
  },512);
  const data=JSON.parse(ctx.content);
  assert.equal(data.messages[0].id,shortId(quote.id,groupId));
  assert.equal(data.messages[1].attachments[0].description,'red train');
  assert.equal(data.messages.at(-2).text,question.text);
  assert.deepEqual(data.triggerIds,['q','next']);
  assert.doesNotMatch(ctx.content,/must never be visible/);
  assert.doesNotMatch(ctx.content,/long-explicit-quote-id/);
  h.expireMedia(Date.now()+mediaMaxAge+100);
  assert.doesNotMatch(prepare(h,question,{...window,pins:['picture']}).content,/red train/);
});

test('large old forwards are bounded only in the request, not in the current trigger or saved rows',()=>{
  const h=new GateHistory();
  const m=make('photo','看这里',{
    embedded:[{kind:'forward',text:'大段转发'.repeat(1200),path:'1'}],
    attachments:[{kind:'image',id:'p',description:'a flower'}],
  });
  h.append(m);
  assert.equal(JSON.parse(prepare(h,m).content).messages[0].embedded[0].text,m.embedded[0].text);
  const next=make('q','这是什么？');
  h.append(next);
  const data=JSON.parse(prepare(h,next).content);
  assert.equal(data.messages[0].clipped,true);
  assert.equal(data.messages[0].embedded,undefined);
  assert.equal(data.messages[0].attachments[0].description,'a flower');
  assert.equal(JSON.parse(h.snapshot().rows[0]).embedded[0].text,m.embedded[0].text);
});

test('host resolves a distant quote alongside the bounded recent suffix',()=>{
  const h=new GateHistory('interest');
  const target=make('long-quoted-message-id','old but explicit');
  h.append(target);
  populate(h);
  const q=make('q','which?',{replyToId:target.id});
  h.append(q);
  const ids=h.before(q,9,[shortId(target.id,groupId)]).map(m=>m.id);
  assert.equal(ids.length,10);
  assert.equal(ids[0],shortId(target.id, groupId));
  assert.equal(ids.at(-1),'219');
  const json=JSON.parse(prepare(h,q,{...window,pins:ids}).content);
  assert.ok(ids.every(id=>json.messages.some(m=>m.id===id)));
  assert.equal(h.before(q,1,['elsewhere'])[0].id,'219');
});

test('optional Main context stays at the request tail and history windows can be disabled per role',()=>{
  const h=new GateHistory('main');
  populate(h);
  const last=make('q','now?');
  h.append(last);
  const normal={kind:'direct',triggers:[last],mainHistory:h};
  const cfg=configSchema.parse({...config,historyWindowKiB:{main:8,mention:12}});
  assert.deepEqual(cfg.historyWindowKiB,{interest:48,main:8,ambient:4});
  const plain=buildContext(cfg,'main',normal);
  const enriched=buildContext(cfg,'main',{...normal,pendingTasks:['task'],linkedContext:[{id:'218',text:'temporary analysis'}]});
  assert.equal(plain.system,enriched.system);
  assert.ok(enriched.content.startsWith(plain.content.split('],"kind":')[0]));
  assert.doesNotMatch(plain.content,/temporary analysis/);
  const full=buildContext({...cfg,historyWindowKiB:{...cfg.historyWindowKiB,main:0}},'main',normal);
  assert.equal(JSON.parse(full.content).messages.length,221);
  assert.ok(JSON.parse(plain.content).messages.length<100);
});

test('quoted albums and pinned forwards keep speakers, every image and bounded forwarded evidence',()=>{
  const h=new GateHistory('interest');
  const album=make('album','原图',{senderName:'小白',attachments:Array.from({length:4},(_,i)=>({
    kind:'image',id:'a'+i,path:String(i),quoted:true,description:'图'+i+' 的描述'.repeat(32),
  })),embedded:[{path:'1',kind:'forward',sender:'甲',text:'转发证据'.repeat(100)}]});
  h.append(album);
  populate(h);
  h.append(make('big','转发',{embedded:[{kind:'forward',path:'1',sender:'乙',text:'超长正文'.repeat(4000)}]}));
  const q=make('question','第2张是谁',{replyToId:'album'});
  h.append(q);
  const saved=h.snapshot();
  const {messages}=JSON.parse(prepare(h,q,{kib:12,keep:10,pins:['big']}).content);
  assert.equal(messages[0].senderName,'小白');
  assert.deepEqual(messages[0].attachments,album.attachments);
  assert.deepEqual(messages[0].embedded,album.embedded);
  assert.equal(messages.at(-2).embedded[0].sender,'乙');
  assert.match(messages.at(-2).embedded[0].text,/超长正文/);
  assert.ok(Buffer.byteLength(JSON.stringify(messages.at(-2)))<=12288);
  assert.equal(messages.at(-2).clipped,true);
  assert.deepEqual(h.snapshot(),saved);
});

test('Main preserves an older album selected by the gate even without a direct quote',()=>{
  const h=new GateHistory('main');
  const album=make('old','图集',{attachments:Array.from({length:4},(_,i)=>({
    kind:'image',id:'image'+i,description:'第'+i+'张'+'海边'.repeat(60),
  }))});
  h.append(album);
  populate(h);
  const last=make('ask','第二张呢');
  h.append(last);
  const ctx=buildContext({...config,historyWindowKiB:{...config.historyWindowKiB,main:8}},'main',{
    kind:'direct',mainHistory:h,triggers:[last],
    contextPins:['old'],
  });
  assert.deepEqual(JSON.parse(ctx.content).messages[0].attachments,album.attachments);
});

test('a late description cannot move the history window or reach an omitted row',()=>{
  const h=new GateHistory();
  const photo=make('photo','one',{attachments:[{kind:'image',id:'file'}]});
  h.append(photo);
  for(let i=0;i<6;i++)h.append(make('row'+i,'a'.repeat(170)));
  const a=make('a','first');
  h.append(a);
  const ask=m=>JSON.parse(h.prepare('stable','batch',[m],256000,96,{}, {kib:2,keep:1}).content);
  const first=ask(a);
  assert.equal(first.messages[0].id,'photo');
  photo.attachments[0].description='late '+'x'.repeat(470);
  h.refresh(photo);
  const b=make('b','second');
  h.append(b);
  const second=ask(b);
  assert.deepEqual(second.messages.slice(0,-1),first.messages);
  assert.equal(second.mediaUpdates[0].id,'photo');
  populate(h,50);
  const c=make('c','third');
  h.append(c);
  const omitted=ask(c);
  assert.ok(!omitted.messages.some(m=>m.id==='photo'));
  assert.equal(omitted.mediaUpdates,undefined);
  assert.doesNotMatch(JSON.stringify(omitted),/late x/);
});

test('nested references pin the nearest eight older rows across both windows and bound linked text',async()=>{
  const {backgroundFor}=await import('../../bin/harness/chat/ambient.js');
  for (const role of ['interest','main']) {
    const history=new GateHistory(role);
    for (let i=0;i<10;i++) history.append(make('ref'+i,'story '+i+'长文本'.repeat(65),
      i?{replyToId:'ref'+(i-1)}:{}));
    populate(history);
    const trigger=make('ask','which one?',{replyToId:'ref9'});
    history.append(trigger);
    const ids=Array.from({length:8},(_,i)=>'ref'+(i+2));
    const data=JSON.parse(prepare(history,trigger,{kib:2,keep:1}).content);
    assert.deepEqual(data.messages.filter(m=>m.id.startsWith('ref')).map(m=>m.id),ids);
    const view=backgroundFor(history,undefined,[trigger],[],new Set(),{limit:0,ageMs:0,kib:0});
    assert.deepEqual(view.linkedContext.map(m=>m.id),ids);
    assert.ok(view.linkedContext.every(m=>m.text.startsWith('story ') && m.clipped));
    assert.ok(Buffer.byteLength(JSON.stringify(view.linkedContext))<=2048);
  }
});

test('references never follow a later arrival, including an apparent cycle',()=>{
  const h=new GateHistory();
  h.append(make('first','original',{replyToId:'future'}));
  h.append(make('future','must not resolve',{replyToId:'first'}));
  const trigger=make('ask','question',{replyToId:'first'});
  h.append(trigger);
  assert.deepEqual(h.before(trigger,0,['first']).map(row=>row.id),['first']);
});

test('all nine short explicit quotes fit without ambient messages',async()=>{
  const {backgroundFor}=await import('../../bin/harness/chat/ambient.js');
  const gate=new GateHistory(),roots=[],triggers=[];
  for (let i=0;i<9;i++) {
    const root=make('r'+i,'short '+i);
    roots.push(root.id);
    gate.append(root);
    triggers.push(make('q'+i,'?',{replyToId:root.id}));
  }
  for (const m of triggers) gate.append(m);
  const result=backgroundFor(gate,undefined,triggers,[],new Set(),{limit:8,ageMs:0,kib:0});
  assert.deepEqual(result.linkedContext.map(m=>m.id),roots);
  assert.ok(Buffer.byteLength(JSON.stringify(result.linkedContext))<=2048);
});

test('a pinned ancestor survives hard compaction and refinement within the main request budget',()=>{
  const h=new GateHistory('main');
  for (let i=0;i<360;i++) h.append(make(i,(i===78?'root-marker':'filler')+'x'.repeat(850)));
  const current=make('ask','explain',{replyToId:'connector'});
  h.append(current);
  const prepared=h.prepare('stable','direct',[current],256000,512,{}, {kib:64,keep:10,pins:['78','connector']});
  assert.ok(h.stats().compactions);
  for (const content of [prepared.content,prepared.compaction?.refine('shortened')??prepared.content]) {
    assert.ok(Buffer.byteLength(content)<256000);
    const {messages}=JSON.parse(content);
    assert.equal(messages.at(-1).id,'ask');
    assert.equal(messages.filter(m=>m.id==='78' && m.text.includes('root-marker')).length,1);
  }
});

test('late captions for an album share the historical byte budget including JSON escaping',()=>{
  const h=new GateHistory('main');
  const album=make('album','one',{attachments:Array.from({length:10},(_,i)=>({kind:'image',id:'file'+i}))});
  h.append(album);
  const ask=m=>{
    h.append(m);
    return JSON.parse(h.prepare('stable','direct',[m],256000,96,{}, {kib:2,keep:1}).content);
  };
  ask(make('a','first'));
  for (const item of album.attachments) item.description='花"'.repeat(235);
  h.refresh(album);
  const {messages,mediaUpdates}=ask(make('b','second'));
  assert.equal(mediaUpdates[0].id,'album');
  assert.ok(mediaUpdates[0].clipped);
  assert.ok(Buffer.byteLength(JSON.stringify({messages:messages.slice(0,-1),mediaUpdates}))<=2048);
});

test('a later trigger can link an intervening message to an ancestor outside the window',()=>{
  for (const role of ['main','interest']) {
    const h=new GateHistory(role);
    h.append(make('old','old story'));
    populate(h);
    const first=make('t1','first',{replyToId:'future'});
    const last=make('t2','second',{replyToId:'middle'});
    for(const m of [first,make('middle','middle',{replyToId:'old'}),last,make('future','too late')]) h.append(m);
    const result=JSON.parse(h.prepare('stable','batch',[first,last],256000,256,{},window).content);
    assert.ok(result.messages.some(row=>row.id==='old'));
    assert.ok(!result.messages.some(row=>row.id==='future'));
    assert.deepEqual(result.triggerIds,['t1','t2']);
  }
});

test('explicit chains keep self attribution and independent forwarded siblings at depth seven and eight',async()=>{
  const {backgroundFor}=await import('../../bin/harness/chat/ambient.js');
  const h=new GateHistory('interest');
  const embedded=[{path:'1',kind:'quote',text:'nested quote'},
    {path:'1.1',kind:'quote',text:'over depth'},
    ...['A','B','C'].map((text,i)=>({path:String(i+2),kind:'parallel',text}))];
  for (let i=8;i>=1;i--) h.append(make('p'+i,i>=7?'':'row'+i,{
    isSelf:i===4,attachments:i>=7?[{id:'a',kind:'file'}]:[],replyToId:i===8?undefined:'p'+(i+1),embedded:i>=7?embedded:undefined}));
  const trigger=make('q','question',{replyToId:'p1'});
  h.append(trigger);
  const view=backgroundFor(h,new GateHistory('main'),[trigger],[],new Set(),{limit:0,ageMs:0,kib:0});
  assert.deepEqual(view.linkedContext.map(r=>r.id),['p8','p7','p6','p5','p4','p3','p2','p1']);
  assert.equal(view.linkedContext.find(r=>r.id==='p4').isSelf,true);
  assert.deepEqual(view.linkedContext[0].embedded.map(r=>r.text),['A','B','C']);
  assert.deepEqual(view.linkedContext[1].embedded.map(r=>r.text),['nested quote','A','B','C']);
  assert.ok(Buffer.byteLength(JSON.stringify(view.linkedContext))<=2048);
});

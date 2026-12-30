import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {GroupArchive} from '../../bin/harness/group-archive.js';
import {ScheduledTasks} from '../../bin/harness/scheduled-tasks.js';
import {openDatabase} from '../../bin/harness/sqlite.js';
import {sourceKey} from '../../bin/shared/storage.js';

const room='ob11:88:group:22';
const msg=(id,userId='11')=>({groupId:room,id,userId,text:'test',attachments:[],timestamp:Date.now()});
const create={action:'create',kind:'agent',source:0,when:{afterSeconds:3600},text:'task',prompt:'frozen'};
const storage=root=>new ScheduledTasks(join(root,'jobs.sqlite'));
const bind=tasks=>tasks.bind([room],async()=>assert.fail('unexpected dispatch'));
function inspect(root,sql) {
  const db=openDatabase(join(root,'jobs.sqlite'));
  try {
    if (sql) db.exec(sql);
    return db.prepare('SELECT * FROM jobs ORDER BY rowid').all();
  } finally { db.close(); }
}

if (process.argv[2]==='crash-after-commit') {
  const root=process.argv[3],tasks=storage(root);
  bind(tasks);
  const log=new GroupArchive(root,()=>true,()=>assert.fail('storage error'));
  const child={...msg('2','12'),replyToId:'1'};
  log.receive(msg('1'));
  log.receive(child);
  assert.ok(tasks.invoke(child,create).committed);
  log.onHidden=()=>process.exit(78);
  log.withdraw(room,'1','11');
  assert.fail('missing callback');
} else {
  const workspace=mkdtempSync(join(tmpdir(),'pot-replay-'));
  after(()=>rmSync(workspace,{recursive:true,force:true}));
  const fixture=()=>mkdtempSync(join(workspace,'case-'));

  test('interrupted recall replays on startup before timer binding, retries failed work and then drains',async t=>{
    const root=fixture();
    const proc=spawnSync(process.execPath,[fileURLToPath(import.meta.url),'crash-after-commit',root],{
      timeout:10000,env:{...process.env,NODE_TEST_CONTEXT:undefined},
    });
    assert.equal(proc.status,78,proc.stderr.toString());
    assert.equal(inspect(root)[0].status,'waiting');
    let failed=0;
    const log=new GroupArchive(root,()=>true,()=>failed++);
    const tasks=storage(root);
    t.after(async()=>{log.close();await tasks.close();});
    log.onReplayBlocked=(group,blocked)=>tasks.holdForRecall(group,blocked);
    log.onHidden=()=>false;
    assert.equal(log.replay(room),false);
    assert.equal(failed,1);
    bind(tasks);
    assert.match(tasks.invoke(msg('read'),{action:'list',source:0}).message,/撤回/);
    const received=[];
    log.onHidden=(group,keys,owner)=>{
      received.push(...keys);
      return tasks.withdrawLinked(group,keys,[],owner);
    };
    assert.equal(log.replay(room),true);
    bind(tasks);
    assert.equal(log.replay(room),true);
    assert.deepEqual(received.sort(),['1','2'].map(id=>sourceKey(room,id)).sort());
    const [row]=inspect(root);
    assert.equal(row.status,'cancelled');
    assert.equal(row.prompt,null);
    assert.equal(row.body,'');
  });

  test('legacy jobs recover only verifiable origins and require fresh instructions for missing origins',async t=>{
    const root=fixture(),old=storage(root);
    bind(old);
    const {id}=old.invoke(msg('1'),create);
    const second=old.invoke(msg('2'),create);
    await old.close();
    inspect(root,"UPDATE jobs SET archive_source=NULL,prompt_archive_source=NULL,reply=CASE rowid WHEN 2 THEN '2' END");
    const tasks=storage(root);
    t.after(()=>tasks.close());
    bind(tasks);
    tasks.withdrawLinked(room,[sourceKey(room,'2')]);
    const rows=inspect(root);
    assert.equal(rows[0].status,'needs_confirmation');
    assert.equal(rows[0].due,null);
    assert.equal(rows[1].id,second.id);
    assert.equal(rows[1].status,'cancelled');
    const update={action:'update',source:0,id,when:{afterSeconds:7200}};
    assert.ok(!tasks.invoke(msg('3'),update).committed);
    assert.ok(tasks.invoke(msg('4'),{...update,text:'new',prompt:'new instructions'}).committed);
    assert.equal(inspect(root)[0].prompt,'new instructions');
  });

  test('a retimed reminder keeps its owner-checked original recall key',async t=>{
    const root=fixture(),tasks=storage(root);
    t.after(()=>tasks.close());
    bind(tasks);
    const {id}=tasks.invoke(msg('1'),{...create,kind:'reminder',prompt:undefined});
    assert.ok(tasks.invoke(msg('2'),{id,source:0,action:'update',when:{afterSeconds:7200}}).committed);
    tasks.withdraw(room,'1','12');
    assert.equal(inspect(root)[0].status,'waiting');
    tasks.withdraw(room,'1','11');
    assert.equal(inspect(root)[0].status,'cancelled');
  });
}

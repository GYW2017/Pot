import { randomBytes } from 'node:crypto';
import { existsSync,mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Message } from '../contracts.js';
import { hash,sourceKey } from '../../shared/storage.js';
import { openDatabase } from '../sqlite.js';
import { containsCredentials } from '../../shared/sensitive-text.js';

interface Protector {
  sealTask(id:string,text:string):Buffer|undefined;
  openTask(id:string,bytes:Uint8Array):string|undefined;
}
export type TaskOwner=Pick<Message,'groupId'|'userId'>;
export type Ticket={id:string;tool:string;state:string;delivery:string;available:boolean};
type Phase='queued'|'running'|'failed'|'cancelled'|'sent'|'unconfirmed';
const day=86400000;
const owner=(m:TaskOwner)=>sourceKey(m.groupId,m.userId);

// No prompts, tool arguments or transport identifiers are persisted.
// A crash around a send is ambiguous. Never replay it automatically.
export class TaskLedger {
  private db?:DatabaseSync;
  private sweep?:NodeJS.Timeout;
  constructor(private readonly file:string,private readonly protector?:Protector,private readonly warn=()=>{}) {}
  private open() {
    if (this.db) return this.db;
    mkdirSync(dirname(this.file),{recursive:true,mode:0o700});
    const db=openDatabase(this.file);
    try {
      db.exec("PRAGMA foreign_keys=ON; CREATE TABLE IF NOT EXISTS tasks("+
        "id TEXT PRIMARY KEY,room TEXT NOT NULL,owner TEXT NOT NULL,tool TEXT NOT NULL,updated INTEGER NOT NULL,"+
        "state TEXT NOT NULL,delivery TEXT NOT NULL,result BLOB);"+
        "CREATE INDEX IF NOT EXISTS tasks_owner ON tasks(owner,updated);"+
        "CREATE TABLE IF NOT EXISTS task_sources(source TEXT NOT NULL,job TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,PRIMARY KEY(source,job));"+
        "CREATE INDEX IF NOT EXISTS job_sources ON task_sources(job);"+
        "UPDATE tasks SET state='interrupted' WHERE state IN ('acknowledging','queued','running');"+
        "UPDATE tasks SET delivery='unconfirmed' WHERE delivery='sending';");
      const prune=()=>db.prepare('DELETE FROM tasks WHERE updated<?').run(Date.now()-day);
      prune();
      this.sweep=setInterval(()=>{try{prune();}catch{this.warn();}},3600000).unref();
      return this.db=db;
    } catch (error) {db.close();throw error;}
  }
  begin(m:TaskOwner,tool:string,sources:readonly string[]) {
    const id=randomBytes(6).toString('hex');
    const db=this.open();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare("INSERT INTO tasks VALUES(?,?,?,?,?,'acknowledging','none',NULL)")
        .run(id,hash(m.groupId),owner(m),tool,Date.now());
      const insert=db.prepare('INSERT OR IGNORE INTO task_sources VALUES(?,?)');
      for (const source of sources) insert.run(sourceKey(m.groupId,source),id);
      db.exec('COMMIT');
    } catch (error) {db.exec('ROLLBACK');throw error;}
    return id;
  }
  link(id:string,keys:readonly string[]) {
    if (!keys.length) return;
    const db=this.open();
    db.prepare('INSERT OR IGNORE INTO task_sources SELECT value,? FROM json_each(?) WHERE EXISTS(SELECT 1 FROM tasks WHERE id=?)')
      .run(id,JSON.stringify(keys),id);
  }
  mark(id:string,phase:Phase) {
    try {
      const db=this.open();
      if (phase==='sent' || phase==='unconfirmed') {
        db.prepare("UPDATE tasks SET delivery=?,updated=?,result=CASE WHEN ?='sent' THEN NULL ELSE result END WHERE id=? AND delivery='sending'")
          .run(phase,Date.now(),phase,id);
      } else {
        db.prepare("UPDATE tasks SET state=?,updated=? WHERE id=? AND delivery='none'").run(phase,Date.now(),id);
      }
    } catch {this.warn();}
  }
  beforeSend(id:string,text?:string) {
    const bytes=text && !containsCredentials(text) && text.length<=4096 ? this.protector?.sealTask(id,text) : undefined;
    return !!this.open().prepare("UPDATE tasks SET state='completed',delivery='sending',result=?,updated=? WHERE id=? AND delivery='none'")
      .run(bytes??null,Date.now(),id).changes;
  }
  list(m:TaskOwner):Ticket[] {
    if (!this.db && !existsSync(this.file)) return [];
    try {
      return this.open().prepare("SELECT id,tool,state,delivery,result IS NOT NULL AS available FROM tasks "+
        "WHERE owner=? AND room=? AND updated>? AND delivery<>'sent' AND state NOT IN ('cancelled','failed') "+
        "ORDER BY updated DESC,rowid DESC LIMIT 8")
        .all(owner(m),hash(m.groupId),Date.now()-day).map(row=>({...row,available:!!row.available})) as Ticket[];
    } catch {this.warn();return [];}
  }
  read(m:TaskOwner,id:string) {
    const row=this.open().prepare("SELECT result FROM tasks WHERE id=? AND owner=? AND room=? AND delivery='unconfirmed' AND updated>?")
      .get(id,owner(m),hash(m.groupId),Date.now()-day);
    if (row?.result instanceof Uint8Array) return this.protector?.openTask(id,row.result);
  }
  claimed(m:TaskOwner,id:string) {
    this.open().prepare("UPDATE tasks SET result=NULL,delivery='sent' WHERE id=? AND owner=? AND room=?")
      .run(id,owner(m),hash(m.groupId));
  }
  revoke(group:string,keys?:readonly string[]) {
    if (!this.db && !existsSync(this.file)) return true;
    try {
      if (!keys) this.open().prepare('DELETE FROM tasks WHERE room=?').run(hash(group));
      else this.open().prepare('DELETE FROM tasks WHERE room=? AND id IN (SELECT job FROM task_sources WHERE source IN (SELECT value FROM json_each(?)))')
        .run(hash(group),JSON.stringify(keys));
      return true;
    } catch {this.warn();return false;}
  }
  close() {
    clearInterval(this.sweep);
    this.db?.close();
    this.db=undefined;
  }
}

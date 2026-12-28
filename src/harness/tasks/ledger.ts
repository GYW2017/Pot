import { currentTurnId } from '../turn.js';
import { maxResultBytes } from './result.js';
import { abbreviated,aggregate } from './dependencies.js';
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
export type Ticket={id:string;tool:string;state:string;delivery:string;available:boolean;updated:number};
export const taskPageSize=8;
export type JobStore=Pick<TaskLedger,'begin'|'mark'|'list'|'read'|'link'|'inherit'|'present'|'claimed'|'revoke'|'beforeSend'>;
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
      // Local diagnostic key only. Ticket projections sent to models omit it.
      if (!db.prepare('PRAGMA table_info(tasks)').all().some(column=>column.name==='turn_id'))
        db.exec('ALTER TABLE tasks ADD COLUMN turn_id TEXT');
      // V1 could not record activity-only topic sources. We cannot
      // reconstruct the old prompts, so fail closed on a room recall.
      if (Number(db.prepare('PRAGMA user_version').get()?.user_version)<2)
        db.exec("BEGIN IMMEDIATE; INSERT OR IGNORE INTO task_sources SELECT '@aggregate',id FROM tasks WHERE result IS NOT NULL; PRAGMA user_version=2; COMMIT;");
      const prune=()=>{
        const cutoff=Date.now()-day;
        db.exec('BEGIN IMMEDIATE');
        try {
          // A retained child must still fail closed on recall after its
          // parent has aged out. Never extend the parent's retention.
          db.prepare("INSERT OR IGNORE INTO task_sources SELECT ?,s.job FROM tasks t "+
            "JOIN task_sources s ON s.source='@parent:'||t.id WHERE t.updated<?").run(aggregate,cutoff);
          db.prepare('DELETE FROM tasks WHERE updated<?').run(cutoff);
          db.exec('COMMIT');
        } catch (error) {db.exec('ROLLBACK');throw error;}
      };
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
      db.prepare("INSERT INTO tasks(id,room,owner,tool,updated,state,delivery,turn_id) VALUES(?,?,?,?,?,'acknowledging','none',?)")
        .run(id,hash(m.groupId),owner(m),tool,Date.now(),currentTurnId()??null);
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
  present(id:string) {
    return !!this.open().prepare('SELECT 1 FROM tasks WHERE id=?').get(id);
  }
  // One edge per reusable summary. Do not materialize the transitive
  // closure on every turn. Only a prior ticket with the same owner fits.
  inherit(id:string,parent:string) {
    const prior=this.open().prepare('SELECT 1 FROM tasks p JOIN tasks t USING(room,owner,tool) '+
      'WHERE p.id=? AND t.id=? AND p.rowid<t.rowid').get(parent,id);
    this.link(id,[prior?'@parent:'+parent:aggregate]);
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
    if (text && Buffer.byteLength(text)>maxResultBytes) throw new RangeError('Task receipt exceeds the delivery budget.');
    const bytes=text && !containsCredentials(text) ? this.protector?.sealTask(id,text) : undefined;
    return !!this.open().prepare("UPDATE tasks SET state='completed',delivery='sending',result=?,updated=? WHERE id=? AND delivery='none'")
      .run(bytes??null,Date.now(),id).changes;
  }
  list(m:TaskOwner):Ticket[] {
    if (!this.db && !existsSync(this.file)) return [];
    try {
      // Fetch only metadata for this owner. The host filters revoked
      // types before projecting a bounded page into the model request.
      return this.open().prepare("SELECT id,tool,state,delivery,updated,(delivery='unconfirmed' AND result IS NOT NULL) AS available FROM tasks "+
        "WHERE owner=? AND room=? AND updated>? AND delivery<>'sent' AND state NOT IN ('cancelled','failed') "+
        "ORDER BY available DESC,updated DESC,rowid DESC")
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
    if (keys && !keys.length) return true;
    if (!this.db && !existsSync(this.file)) return true;
    try {
      if (!keys) this.open().prepare('DELETE FROM tasks WHERE room=?').run(hash(group));
      else this.open().prepare('WITH RECURSIVE affected(job) AS ('+
        'SELECT job FROM task_sources JOIN tasks ON tasks.id=job WHERE room=? AND source IN (SELECT value FROM json_each(?)) '+
        "UNION SELECT s.job FROM affected a JOIN task_sources s ON s.source='@parent:'||a.job) "+
        'DELETE FROM tasks WHERE room=? AND id IN (SELECT job FROM affected)')
        .run(hash(group),JSON.stringify([aggregate,...keys,...keys.map(abbreviated)]),hash(group));
      return true;
    } catch {this.warn();return false;}
  }
  close() {
    clearInterval(this.sweep);
    this.db?.close();
    this.db=undefined;
  }
}

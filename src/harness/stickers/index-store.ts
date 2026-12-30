import { existsSync, lstatSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../sqlite.js';
import { InputError } from '../../shared/errors.js';
import { keywords, moodTerms } from './matching.js';
import type { Format, InspectedImage } from './files.js';

export const unusedMs=30*86400000;
const dayNumber=(at:number)=>Math.floor((at+8*3600000)/86400000);
export interface StickerRow {
  scope:string;
  digest:string;
  format:Format;
  tags:string;
  favorite:number;
  enabled:number;
  seen:number;
  uses:number;
  created:number;
  retentionAt:number|null;
  lastUsed:number|null;
}

// The blob is shared, the grant and usage counters are not. Deleting one
// grant cascades only to that scope's search terms and source references.
export class StickerIndex {
  private handle?:DatabaseSync;
  private closed=false;
  constructor(private readonly file:string) {}

  get exists() {return !this.closed && (!!this.handle || existsSync(this.file));}
  close() {this.closed=true;this.handle?.close();this.handle=undefined;}

  private get db() {
    if (this.closed) throw new InputError('图库已关闭。');
    if (this.handle) return this.handle;
    mkdirSync(dirname(this.file),{recursive:true,mode:0o700});
    const existing=lstatSync(this.file,{throwIfNoEntry:false});
    if (existing && !existing.isFile()) throw new Error('Invalid sticker database.');
    const db=openDatabase(this.file,'NORMAL');
    try {
      db.exec(`PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS stickers(
          scope TEXT NOT NULL,digest TEXT NOT NULL,format TEXT NOT NULL,tags TEXT NOT NULL,
          favorite INTEGER NOT NULL DEFAULT 0,enabled INTEGER NOT NULL DEFAULT 1,
          seen INTEGER NOT NULL DEFAULT 0,uses INTEGER NOT NULL DEFAULT 0,
          created INTEGER NOT NULL,lastUsed INTEGER,PRIMARY KEY(scope,digest));
        CREATE INDEX IF NOT EXISTS files ON stickers(digest);
        CREATE TABLE IF NOT EXISTS sticker_files(
          pixels TEXT PRIMARY KEY,digest TEXT UNIQUE NOT NULL,format TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS sticker_aliases(
          original TEXT PRIMARY KEY,digest TEXT NOT NULL REFERENCES sticker_files(digest) ON DELETE CASCADE);
        CREATE INDEX IF NOT EXISTS variant_file ON sticker_aliases(digest);
        CREATE TABLE IF NOT EXISTS terms(
          scope TEXT NOT NULL,term TEXT NOT NULL,digest TEXT NOT NULL,PRIMARY KEY(scope,term,digest),
          FOREIGN KEY(scope,digest) REFERENCES stickers(scope,digest) ON DELETE CASCADE);
        CREATE INDEX IF NOT EXISTS term_owner ON terms(scope,digest);
        CREATE TABLE IF NOT EXISTS sources(
          source TEXT PRIMARY KEY,scope TEXT NOT NULL,digest TEXT NOT NULL,
          FOREIGN KEY(scope,digest) REFERENCES stickers(scope,digest) ON DELETE CASCADE);
        CREATE INDEX IF NOT EXISTS by_sticker ON sources(scope,digest);
        CREATE TABLE IF NOT EXISTS usage_days(
          scope TEXT NOT NULL,digest TEXT NOT NULL,day INTEGER NOT NULL,sends INTEGER NOT NULL,
          PRIMARY KEY(scope,digest,day),
          FOREIGN KEY(scope,digest) REFERENCES stickers(scope,digest) ON DELETE CASCADE);
        CREATE INDEX IF NOT EXISTS usage_age ON usage_days(day);`);
      if (!db.prepare('PRAGMA table_info(stickers)').all().some(column=>column.name==='retentionAt'))
        db.exec('ALTER TABLE stickers ADD COLUMN retentionAt INTEGER');
      const unused=db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='unused'").get();
      if (unused && !String(unused.sql).includes('retentionAt')) db.exec('DROP INDEX IF EXISTS unused');
      db.exec("CREATE INDEX IF NOT EXISTS unused ON stickers("+
        "max(coalesce(lastUsed,0),coalesce(retentionAt,created))) WHERE scope<>'global' AND favorite=0 AND enabled=1");
      this.handle=db;
      return db;
    } catch(error) {db.close();throw error;}
  }

  private change(work:()=>void) {
    const db=this.db;
    db.exec('BEGIN IMMEDIATE');
    try {work();db.exec('COMMIT');}
    catch (error) {db.exec('ROLLBACK');throw error;}
  }

  private index(scope:string,digest:string,tags:string) {
    this.db.prepare('DELETE FROM terms WHERE scope=? AND digest=?').run(scope,digest);
    const insert=this.db.prepare('INSERT INTO terms VALUES(?,?,?)');
    for (const term of keywords(tags,true)) insert.run(scope,term,digest);
  }

  // Rebuild old search terms in small transactions, without touching
  // usage counters, grants or the image files. A restart can resume safely.
  reindex(after=0) {
    if (!this.exists || Number(this.db.prepare('PRAGMA user_version').get()?.user_version)>=1) return;
    const rows=this.db.prepare('SELECT rowid,scope,digest,tags FROM stickers WHERE rowid>? ORDER BY rowid LIMIT 32').all(after);
    this.change(()=>{
      for (const row of rows) this.index(String(row.scope),String(row.digest),String(row.tags));
      if (rows.length<32) this.db.exec('PRAGMA user_version=1');
    });
    if (rows.length===32) return Number(rows.at(-1)!.rowid);
  }

  // Existing v1 files were already converted. Index their actual pixels
  // in place without rewriting files, tags, counters or retention timestamps.
  legacy() {
    if (!this.exists) return [];
    return this.db.prepare(`SELECT DISTINCT digest,format FROM stickers s
      WHERE NOT EXISTS(SELECT 1 FROM sticker_aliases a WHERE a.original=s.digest)`)
      .all() as unknown as {digest:string;format:Format}[];
  }

  rememberExisting(image:InspectedImage) {
    this.change(()=>{
      if (!this.db.prepare('SELECT 1 FROM stickers WHERE digest=?').get(image.digest)) return;
      this.db.prepare('INSERT OR IGNORE INTO sticker_files VALUES(?,?,?)')
        .run(image.pixels,image.digest,image.format);
      this.db.prepare('INSERT OR IGNORE INTO sticker_aliases SELECT ?,digest FROM sticker_files WHERE pixels=?')
        .run(image.digest,image.pixels);
    });
  }

  known(original:string) {
    if (!this.exists) return;
    return this.db.prepare(`SELECT f.pixels,f.digest,f.format FROM sticker_aliases a
      JOIN sticker_files f ON f.digest=a.digest WHERE a.original=?`)
      .get(original) as unknown as {pixels:string;digest:string;format:Format}|undefined;
  }

  // Only a live, searchable grant in this room may skip a new decision.
  // A matching global file or another room's approval is insufficient.
  activeDigest(scope:string,pixels:string,now:number) {
    if (scope==='global' || !this.exists) return;
    return this.db.prepare(`SELECT s.digest FROM sticker_files f JOIN stickers s ON s.digest=f.digest
      WHERE f.pixels=? AND s.scope=? AND s.enabled=1
        AND (s.favorite=1 OR max(coalesce(s.lastUsed,0),coalesce(s.retentionAt,s.created))>?)
        AND EXISTS(SELECT 1 FROM terms t WHERE t.scope=s.scope AND t.digest=s.digest)`)
      .get(pixels,scope,now-unusedMs)?.digest as string|undefined;
  }

  private recordSource(source:string,scope:string,digest:string) {
    const seen=this.db.prepare('INSERT OR IGNORE INTO sources VALUES(?,?,?)').run(source,scope,digest);
    if (seen.changes) this.db.prepare('UPDATE stickers SET seen=seen+1 WHERE scope=? AND digest=?').run(scope,digest);
  }

  observeExisting(scope:string,image:InspectedImage,now:number,source:string,install?:()=>void) {
    this.change(()=>{
      // A deletion, expiry or revocation during file verification must
      // never recreate a grant using the previous approval.
      const digest=this.activeDigest(scope,image.pixels,now);
      if (!digest) return;
      if (image.digest===digest) install?.();
      this.db.prepare('INSERT OR IGNORE INTO sticker_aliases VALUES(?,?)').run(image.digest,digest);
      this.recordSource(source,scope,digest);
    });
  }

  register(scope:string,image:InspectedImage,tags:string,now:number,source:string|undefined,install:()=>void) {
    this.change(()=>{
      const stored=this.db.prepare('SELECT digest,format FROM sticker_files WHERE pixels=?')
        .get(image.pixels) as {digest:string;format:Format}|undefined;
      const {digest,format}=stored ?? image;
      if (!stored || digest===image.digest) install();
      if (!stored) this.db.prepare('INSERT INTO sticker_files VALUES(?,?,?)').run(image.pixels,digest,format);
      this.db.prepare('INSERT OR IGNORE INTO sticker_aliases VALUES(?,?)').run(image.digest,digest);
      // Expiry is effective before the hourly sweep. Replace only this grant
      // and its dependent rows, keeping the shared file and its aliases.
      this.db.prepare("DELETE FROM stickers WHERE scope=? AND digest=? AND scope<>'global' AND favorite=0 AND enabled=1 "+
        'AND max(coalesce(lastUsed,0),coalesce(retentionAt,created))<=?')
        .run(scope,digest,now-unusedMs);
      const added=this.db.prepare('INSERT OR IGNORE INTO stickers(scope,digest,format,tags,created) VALUES(?,?,?,?,?)')
        .run(scope,digest,format,tags,now);
      // A positive decision may fill a legacy placeholder, never overwrite a curated label.
      const enriched=!added.changes &&
        this.db.prepare('UPDATE stickers SET tags=? WHERE scope=? AND digest=? AND NOT EXISTS '+
          '(SELECT 1 FROM terms WHERE scope=stickers.scope AND digest=stickers.digest)')
          .run(tags,scope,digest).changes;
      if (added.changes || enriched) this.index(scope,digest,tags);
      if (source) this.recordSource(source,scope,digest);
    });
  }

  find(scope:string,digest:string) {
    if (!this.exists) return;
    return this.db.prepare('SELECT * FROM stickers WHERE scope=? AND digest=?').get(scope,digest) as unknown as StickerRow|undefined;
  }

  list(scope:string,query:string,offset:number,now:number) {
    if (!this.exists) return [];
    const day=dayNumber(now);
    return this.db.prepare(`SELECT s.*,coalesce((SELECT sum(sends) FROM usage_days d
      WHERE d.scope=s.scope AND d.digest=s.digest AND d.day BETWEEN ? AND ?),0) AS week
      FROM (SELECT * FROM stickers WHERE scope=? AND (scope='global' OR favorite=1 OR enabled=0 OR
        max(coalesce(lastUsed,0),coalesce(retentionAt,created))>?) AND instr(lower(tags),lower(?))>0
        ORDER BY favorite DESC,created DESC,digest LIMIT 25 OFFSET ?) s`)
      .all(day-6,day,scope,now-unusedMs,query,offset) as unknown as (StickerRow & {week:number})[];
  }

  update(scope:string,digest:string,tags:string,favorite:boolean,enabled:boolean,now:number) {
    this.change(()=>{
      if (!this.db.prepare(`UPDATE stickers SET tags=?,favorite=?,enabled=?,retentionAt=CASE
          WHEN scope<>'global' AND (favorite=1 AND ?=0 OR enabled=0 AND ?=1) THEN ? ELSE retentionAt END
          WHERE scope=? AND digest=?`).run(tags,Number(favorite),Number(enabled),Number(favorite),Number(enabled),now,scope,digest).changes)
        throw new InputError('表情包已移除。');
      this.index(scope,digest,tags);
    });
  }

  available(scope:string,now:number) {
    return this.exists && !!this.db.prepare('SELECT 1 FROM stickers WHERE scope IN (?,?) AND enabled=1 '+
      "AND (stickers.scope='global' OR favorite=1 OR max(coalesce(lastUsed,0),coalesce(retentionAt,created))>?) "+
      'AND EXISTS (SELECT 1 FROM terms WHERE terms.scope=stickers.scope '+
      'AND terms.digest=stickers.digest) LIMIT 1').get(scope,'global',now-unusedMs);
  }

  moods(scope:string,now:number) {
    if (!this.exists) return [];
    // CROSS JOIN keeps SQLite on the (scope,term,digest) index first.
    // A missing mood must not scan every sticker in a large library.
    const values=moodTerms.map(()=>'(?)').join(',');
    const rows=this.db.prepare(`WITH moods(term) AS (VALUES ${values})
      SELECT term FROM moods WHERE EXISTS (
        SELECT 1 FROM terms t CROSS JOIN stickers s USING(scope,digest)
        WHERE t.scope IN (?,?) AND t.term=moods.term AND s.enabled=1
          AND (s.scope='global' OR s.favorite=1 OR max(coalesce(s.lastUsed,0),coalesce(s.retentionAt,s.created))>?)
      ) ORDER BY term LIMIT 16`).all(...moodTerms,scope,'global',now-unusedMs);
    return rows.map(row=>String(row.term).replace(/^@/,''));
  }

  matches(scope:string,mood:string,now:number) {
    const words=keywords(mood);
    if (!words.length || !this.exists) return [];
    const placeholders=words.map(()=>'?').join(',');
    return this.db.prepare(`SELECT s.*,count(*) AS score FROM terms t CROSS JOIN stickers s USING(scope,digest)
      WHERE t.scope IN (?,?) AND t.term IN (${placeholders}) AND s.enabled=1 AND
        (s.scope='global' OR s.favorite=1 OR max(coalesce(s.lastUsed,0),coalesce(s.retentionAt,s.created))>?)
      GROUP BY s.scope,s.digest ORDER BY score DESC,s.favorite DESC,min(s.seen,10) DESC,s.lastUsed LIMIT 32`)
      .all(scope,'global',...words,now-unusedMs) as unknown as (StickerRow & {score:number})[];
  }

  used(row:StickerRow,now:number) {
    this.change(()=>{
      const result=this.db.prepare('UPDATE stickers SET uses=uses+1,lastUsed=? WHERE scope=? AND digest=? AND created=?')
        .run(now,row.scope,row.digest,row.created);
      if (result.changes) this.db.prepare('INSERT INTO usage_days VALUES(?,?,?,1) '+
        'ON CONFLICT(scope,digest,day) DO UPDATE SET sends=sends+1').run(row.scope,row.digest,dayNumber(now));
    });
  }

  bySource(source:string) {
    if (!this.exists) return;
    return this.db.prepare('SELECT s.* FROM sources JOIN stickers s USING(scope,digest) WHERE source=?')
      .get(source) as unknown as StickerRow|undefined;
  }

  // Remove each affected grant in its own transaction. If the last
  // file cannot be unlinked, its source must remain available for replay.
  withdrawSources(scope:string,sources:readonly string[],unlink:(digest:string,format:Format)=>void) {
    if (!this.exists || !sources.length) return false;
    const keys=JSON.stringify(sources);
    const rows=this.db.prepare('SELECT DISTINCT s.digest,s.format FROM sources r JOIN stickers s USING(scope,digest) '+
      'WHERE r.scope=? AND r.source IN (SELECT value FROM json_each(?))').all(scope,keys) as {digest:string;format:Format}[];
    for (const {digest,format} of rows) {
      this.change(()=>{
        const removed=this.db.prepare('DELETE FROM sources WHERE scope=? AND digest=? AND source IN (SELECT value FROM json_each(?))')
          .run(scope,digest,keys);
        if (!removed.changes) return;
        if (this.db.prepare('SELECT 1 FROM sources WHERE scope=? AND digest=? LIMIT 1').get(scope,digest)) {
          this.db.prepare('UPDATE stickers SET seen=seen-? WHERE scope=? AND digest=?').run(removed.changes,scope,digest);
        } else {
          this.dropGrant(scope,digest,()=>unlink(digest,format));
        }
      });
    }
    return !!rows.length;
  }

  trimUsage(now:number) {
    if (this.exists) this.db.prepare('DELETE FROM usage_days WHERE day<?').run(dayNumber(now)-6);
  }

  groups() {
    if (!this.exists) return [];
    return this.db.prepare("SELECT scope,count(*) AS count FROM stickers WHERE scope<>'global' GROUP BY scope")
      .all() as unknown as {scope:string;count:number}[];
  }

  removalBatch(scope:string) {
    if (!this.exists || scope==='global') return [];
    return this.db.prepare('SELECT scope,digest,format FROM stickers WHERE scope=? LIMIT 64')
      .all(scope) as unknown as Pick<StickerRow,'scope'|'digest'|'format'>[];
  }

  expired(now:number) {
    if (!this.exists) return [];
    return this.db.prepare("SELECT * FROM stickers WHERE scope<>'global' AND favorite=0 AND enabled=1 AND "+
      'max(coalesce(lastUsed,0),coalesce(retentionAt,created))<=? LIMIT 64')
      .all(now-unusedMs) as unknown as StickerRow[];
  }

  retained(row:StickerRow,now:number) {
    return row.scope==='global' || !!row.favorite || !row.enabled ||
      Math.max(row.lastUsed??0,row.retentionAt??row.created)>now-unusedMs;
  }

  private dropGrant(scope:string,digest:string,unlink:()=>void) {
    this.db.prepare('DELETE FROM stickers WHERE scope=? AND digest=?').run(scope,digest);
    if (!this.db.prepare('SELECT 1 FROM stickers WHERE digest=?').get(digest)) {
      this.db.prepare('DELETE FROM sticker_files WHERE digest=?').run(digest);
      unlink();
    }
  }

  remove(row:Pick<StickerRow,'scope'|'digest'|'format'>,unlink:()=>void) {
    this.change(()=>this.dropGrant(row.scope,row.digest,unlink));
  }
}

import type { DatabaseSync } from 'node:sqlite';

// Administrative history and recall receipts describe actual platform events.
// Models must also forget every retained descendant, including bot replies.
// UNION terminates even if a broken reply chain contains a cycle.
function exclude(db:DatabaseSync,root?:string) {
  const seeds=root===undefined ? `SELECT id FROM archive_receipts
    WHERE withdrawn=1 AND (expires IS NULL OR expires>unixepoch())
    UNION SELECT id FROM messages WHERE model_hidden=1` : 'SELECT ?';
  const update=db.prepare(`WITH RECURSIVE hidden(id) AS (
    ${seeds}
    UNION SELECT m.id FROM messages m JOIN hidden h ON m.reply=h.id
  ) UPDATE messages SET model_hidden=1 WHERE model_hidden=0 AND id IN (SELECT id FROM hidden)
    ${root===undefined ? '' : 'RETURNING id'}`);
  if (root===undefined) { update.run();return []; }
  const ids=update.all(root).map(row=>String(row.id));
  if (ids.length) db.prepare('INSERT OR IGNORE INTO pending_revocations(id) SELECT value FROM json_each(?)')
    .run(JSON.stringify(ids));
  return ids;
}

export function installVisibility(db:DatabaseSync) {
  // The original visibility view missed children arriving after a recall.
  // Repair those databases as well as archives predating the view.
  const version=Number(db.prepare('PRAGMA user_version').get()?.user_version);
  if (version>=2 && db.prepare("SELECT 1 FROM sqlite_master WHERE type='view' AND name='model_messages'").get()) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!db.prepare('PRAGMA table_info(messages)').all().some(column=>column.name==='model_hidden'))
      db.exec('ALTER TABLE messages ADD COLUMN model_hidden INTEGER NOT NULL DEFAULT 0');
    db.exec(`CREATE TABLE IF NOT EXISTS pending_revocations(id TEXT PRIMARY KEY, owner TEXT);
      CREATE INDEX IF NOT EXISTS message_parent ON messages(reply) WHERE reply IS NOT NULL;
      CREATE VIEW IF NOT EXISTS model_messages AS SELECT * FROM messages WHERE model_hidden=0`);
    exclude(db);
    // Old databases did not record whether other stores completed cleanup.
    db.exec(`INSERT OR IGNORE INTO pending_revocations(id) SELECT id FROM messages WHERE model_hidden=1;
      INSERT OR IGNORE INTO pending_revocations(id) SELECT id FROM archive_receipts
        WHERE withdrawn=1 AND (expires IS NULL OR expires>unixepoch());`);
    if (version<2) db.exec('PRAGMA user_version=2');
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

// Called inside the append transaction. A reply can itself be the missing
// link between a withdrawn parent and descendants already stored out of order.
export function inheritVisibility(db:DatabaseSync,id:string,parent:string) {
  const hidden=db.prepare(`SELECT 1 FROM messages WHERE id=? AND model_hidden=1
    UNION ALL SELECT 1 FROM archive_receipts WHERE id=? AND withdrawn=1
      AND (expires IS NULL OR expires>unixepoch()) LIMIT 1`).get(parent,parent);
  if (!hidden) return;
  return exclude(db,id);
}

export function recordWithdrawal(db:DatabaseSync,id:string,owner?:string) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT OR REPLACE INTO archive_receipts VALUES(?,1,'+
      'CASE WHEN EXISTS(SELECT 1 FROM messages WHERE id=?) THEN NULL ELSE unixepoch()+604800 END)').run(id,id);
    const removed=exclude(db,id);
    db.prepare(`INSERT INTO pending_revocations VALUES(?,?)
      ON CONFLICT(id) DO UPDATE SET owner=coalesce(pending_revocations.owner,excluded.owner)`).run(id,owner??null);
    db.exec('COMMIT');
    return removed;
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

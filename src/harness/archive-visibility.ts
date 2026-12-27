import type { DatabaseSync } from 'node:sqlite';

// Administrative history and recall receipts describe actual platform events.
// Models must also forget every retained descendant, including bot replies.
// UNION terminates even if a broken reply chain contains a cycle.
function exclude(db:DatabaseSync,root?:string) {
  const seeds=root===undefined ? 'SELECT id FROM archive_receipts WHERE withdrawn=1' : 'SELECT ?';
  const update=db.prepare(`WITH RECURSIVE hidden(id) AS (
    ${seeds}
    UNION SELECT m.id FROM messages m JOIN hidden h ON m.reply=h.id
  ) UPDATE messages SET model_hidden=1 WHERE id IN (SELECT id FROM hidden)`);
  if (root===undefined) update.run();
  else update.run(root);
}

export function installVisibility(db:DatabaseSync) {
  // Migrate old receipts once, before any quote, search or group profile read.
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='view' AND name='model_messages'").get()) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!db.prepare('PRAGMA table_info(messages)').all().some(column=>column.name==='model_hidden'))
      db.exec('ALTER TABLE messages ADD COLUMN model_hidden INTEGER NOT NULL DEFAULT 0');
    db.exec(`CREATE INDEX IF NOT EXISTS message_parent ON messages(reply) WHERE reply IS NOT NULL;
      CREATE VIEW IF NOT EXISTS model_messages AS SELECT * FROM messages WHERE model_hidden=0`);
    exclude(db);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

export function recordWithdrawal(db:DatabaseSync,id:string) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT OR REPLACE INTO archive_receipts VALUES(?,1,'+
      'CASE WHEN EXISTS(SELECT 1 FROM messages WHERE id=?) THEN NULL ELSE unixepoch()+604800 END)').run(id,id);
    exclude(db,id);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

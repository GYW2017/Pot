-- Synthetic jobs and receipts exported from 81e4e24 via ScheduledTasks.invoke.
-- qq:123:group:G / alice, clock at 2026-12-25 23:59 Beijing. Created eight days earlier,
-- edited at 23:57 after creation receipts expired. Only the first edit became a reminder.
-- The second agent finished at 23:58 and saved its answer. The third was always a reminder.
CREATE TABLE jobs(
   id TEXT PRIMARY KEY, scope TEXT NOT NULL, owner TEXT NOT NULL, kind TEXT NOT NULL,
   body TEXT NOT NULL, rule TEXT NOT NULL, due INTEGER, reply TEXT, expires INTEGER,
   last INTEGER, status TEXT NOT NULL, result TEXT
, archive_source TEXT, prompt_archive_source TEXT, prompt_source TEXT, prompt TEXT, source TEXT, retry_count INTEGER NOT NULL DEFAULT 0, scheduled_due INTEGER);
INSERT INTO "jobs" VALUES('ea114c3a6d','aa76f2bd7ece4f16bc64cf092820f603d82e2e97a8f6552f8359002fb98e3e4a','66a19685a883a2dbc0e86af11a9c4f37df99d554f9a9fabb328af632f146e36c','reminder','converted title','{"at":"2026-12-26 00:01"}',1798214460000,'convert',1798214515000,NULL,'waiting',NULL,'07287b56cd84b04c2b72e45db57feca1d725411bdce387497ff308dead09f0bb','d8be4db41fc7e031d1580d8ef9b6dc27fa8c4263f56d6e98025cf7a7c05cbf2c',NULL,NULL,'c4912e1b349f74f73eb6b012e4d19cc917e06f66b7e285efc1c7561bd525af8e',0,NULL);
INSERT INTO "jobs" VALUES('b82373993c','aa76f2bd7ece4f16bc64cf092820f603d82e2e97a8f6552f8359002fb98e3e4a','66a19685a883a2dbc0e86af11a9c4f37df99d554f9a9fabb328af632f146e36c','agent','finished title','{"at":"2026-12-25 23:58"}',NULL,NULL,NULL,1798214340000,'sent','answer for finished title','62af73485a5f971773340b262e678993323bad44d9f837fde78e9b417fb9ff48','62af73485a5f971773340b262e678993323bad44d9f837fde78e9b417fb9ff48','60aa5a41bf1967fe30119377c7f18351930771f8df11f8b8833fd18972ed5ad8','changed','60aa5a41bf1967fe30119377c7f18351930771f8df11f8b8833fd18972ed5ad8',0,NULL);
INSERT INTO "jobs" VALUES('0ace6921c7','aa76f2bd7ece4f16bc64cf092820f603d82e2e97a8f6552f8359002fb98e3e4a','66a19685a883a2dbc0e86af11a9c4f37df99d554f9a9fabb328af632f146e36c','reminder','plain reminder','{"at":"2026-12-26 00:01"}',1798214460000,NULL,NULL,NULL,'waiting',NULL,'0648184d196b45bcce371db0544d84df85401505c40ba3c4305272fabe9bd91d','0648184d196b45bcce371db0544d84df85401505c40ba3c4305272fabe9bd91d',NULL,NULL,'eb2d572cb3c05bece29a49673a65c73614829371e39c71b559ea7a8a81d8f3b7',0,NULL);
CREATE TABLE receipts(event TEXT PRIMARY KEY,created INTEGER NOT NULL,job TEXT NOT NULL);
INSERT INTO "receipts" VALUES('10dc2ca3913fcbbd614fcae07487ea7206a11b9e7fe8db57553a0844cc9e5711',1798214220000,'ea114c3a6d');
INSERT INTO "receipts" VALUES('c4912e1b349f74f73eb6b012e4d19cc917e06f66b7e285efc1c7561bd525af8e',1798214220000,'ea114c3a6d');
INSERT INTO "receipts" VALUES('60aa5a41bf1967fe30119377c7f18351930771f8df11f8b8833fd18972ed5ad8',1798214220000,'b82373993c');

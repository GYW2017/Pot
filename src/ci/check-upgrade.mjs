// Run only on a disposable CI checkout. Compare tar members, link targets
// and content, ignoring intentionally variable timestamps and ownership.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('../../',import.meta.url)));
function snapshot() {
  execFileSync(process.execPath,['src/pack-lite.mjs'],{stdio:'inherit'});
  const dir=mkdtempSync(join(tmpdir(),'pot-upgrade-'));
  try {
    execFileSync('tar',['-xzf','bin/pot-lite.tar.gz','-C',dir]);
    const files=new Map();
    for (const entry of readdirSync(dir,{recursive:true,withFileTypes:true})) {
      const file=join(entry.parentPath,entry.name);
      files.set(file.slice(dir.length),entry.isSymbolicLink()?'link:'+readlinkSync(file):
        entry.isDirectory()?'dir':createHash('sha256').update(readFileSync(file)).digest('hex'));
    }
    return files;
  } finally { rmSync(dir,{recursive:true,force:true}); }
}
const clean=snapshot();
for (const dir of ['bin/harness/documents','bin/plugin/content/pi-stt','bin/admin/web']) {
  mkdirSync(dir,{recursive:true});
  writeFileSync(dir+'/obsolete-fixture.js','throw Error("obsolete")',{flag:'wx'});
}
execFileSync(process.execPath,['src/build.mjs'],{stdio:'inherit'});
const upgrade=snapshot();
for (const file of new Set([...clean.keys(),...upgrade.keys()])) assert.equal(upgrade.get(file),clean.get(file),file);

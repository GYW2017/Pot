// Check the actual emitted static graph (including generated catalogs) and
// literal dynamic imports. Type-only contracts disappear during compilation.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SourceTextModule } from 'node:vm';

process.chdir(fileURLToPath(new URL('../../bin/',import.meta.url)));
const files=['shared','network','harness','bridge','admin','plugin'].flatMap(dir=>
  readdirSync(dir,{recursive:true}).filter(file=>file.endsWith('.js')).map(file=>dir+'/'+file.replaceAll('\\','/')));
const allowed={
  shared:[],
  network:['shared'],
  harness:['shared','network','plugin','bridge/protocol.js','bridge/image-file.js'],
  admin:['shared','network','harness','plugin','bridge/protocol.js','bridge/image-file.js'],
  bridge:['shared','plugin/content/speech-catalog.js','plugin/content/vision-adapters.js',
    'plugin/providers/drawing-catalog.js','plugin/providers/search-catalog.js'],
  plugin:['shared','network','harness/content/plugin.js','harness/recognition.js','harness/agents.js',
    'bridge/gif.js','bridge/protocol.js','bridge/provider-usage.js','bridge/image-file.js'],
};
const graph=new Map();
for (const file of files) {
  const source=readFileSync(file,'utf8');
  const imports=new SourceTextModule(source).dependencySpecifiers;
  const local=[];
  const layer=file.split('/')[0];
  for (const spec of [...imports,...Array.from(source.matchAll(/\bimport\(['"]([^'"]+)['"]\)/g),m=>m[1])]) {
    if (spec.startsWith('.')) {
      const target=posix.join(posix.dirname(file),spec);
      const dest=target.split('/')[0];
      assert.ok(layer===dest || allowed[layer].includes(dest) || allowed[layer].includes(target),file+' -> '+target);
      local.push(target);
    } else if (/^@earendil-works\/pi-(?:ai|coding-agent)\b/.test(spec)) local.push(spec);
  }
  graph.set(file,local);
}
const seen=new Set();
function host(file,from) {
  if (seen.has(file)) return;
  seen.add(file);
  assert.ok(graph.has(file) && (!file.startsWith('bridge/') || allowed.harness.includes(file)),from+' -> '+file);
  for (const next of graph.get(file)) host(next,file);
}
for (const file of files) if (/^(admin|harness|shared|network)\//.test(file)) host(file);

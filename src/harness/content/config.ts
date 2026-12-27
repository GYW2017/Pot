import { lstatSync,readFileSync } from 'node:fs';
import { z } from 'zod';

const id=z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/);
const hours=z.int().min(1).max(8760);
export const selection=z.strictObject({
  image:id.nullable(),detail:id.nullable(),document:id.nullable(),card:id.nullable(),
  audio:id.nullable().default(null),video:z.null().default(null),
});
export const senderSelection=z.strictObject({image:id.nullable(),audio:id.nullable(),document:id.nullable()});
export const cacheHours=z.strictObject({image:hours.default(168),detail:hours.default(168),audio:hours.default(24)});
export const contentConfig=z.strictObject({
  providers:z.record(id,z.strictObject({plugin:id,options:z.record(z.string(),z.unknown()).default({})})),
  resolvers:selection,
  senders:senderSelection.optional(),
  cacheHours:cacheHours.prefault({}),
});
export function readContentConfig(file:string) {
  const info=lstatSync(file);
  if (!info.isFile() || info.size>262144) throw Error('Invalid content settings file.');
  return upgradeContent(JSON.parse(readFileSync(file,'utf8')));
}
// Old installations used the platform's standard media output. Install
// explicit outbound references once, without borrowing any inbound choice.
export function upgradeContent(raw:unknown) {
  const config=contentConfig.parse(raw);
  function ensure(id:string,plugin:string) {
    const configured=Object.entries(config.providers).find(([,v])=>v.plugin===plugin);
    if (configured) return configured[0];
    let key=id;
    for (let n=2;Object.hasOwn(config.providers,key);n++) key=id+n;
    config.providers[key]={plugin,options:{}};
    return key;
  }
  ensure('speech','pi-stt');
  const standard=ensure('standard','standard-media');
  ensure('compatible','compatible-image');
  config.senders??={image:standard,audio:standard,document:ensure('local','local-document')};
  return contentConfig.parse(config);
}
export const defaults=upgradeContent({
  providers:{pi:{plugin:'pi-vision'},local:{plugin:'local-document'},share:{plugin:'share-card'},speech:{plugin:'pi-stt'}},
  resolvers:{image:'pi',detail:'pi',document:'local',card:'share'},
});

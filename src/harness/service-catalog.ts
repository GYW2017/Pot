import { services } from '../plugin/providers/services.js';

// Discovery order never determines routing. Conflicting names and defaults
// must be fixed at build time, before any saved setting can select a service.
function unique<T>(items:readonly T[],name:string) {
  if (items.length>1) throw Error('Ambiguous default for '+name);
  return items[0];
}
if (new Set(services.map(item=>item.id)).size!==services.length)
  throw Error('Duplicate service plugin.');

export { services };
export const defaultVoice=unique(services.filter(s=>s.voice?.default),'voice');
export const defaultDraw=unique(services.filter(s=>s.defaultFor?.includes('draw')),'draw')?.id;
export const defaultSearch=unique(services.filter(s=>s.defaultFor?.includes('search')),'search')?.id;

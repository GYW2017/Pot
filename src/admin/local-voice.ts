import { readFileSync } from 'node:fs';
import { Providers } from '../harness/providers.js';
import { local } from './loopback.js';
import { z } from 'zod';
import { BridgeError } from '../shared/errors.js';
import type { Synthesizer } from '../harness/service-plugin.js';
import { services,defaultVoice } from '../harness/service-catalog.js';
import type { VoiceProvider } from '../harness/contracts.js';

const endpoint = z.strictObject({
  port:z.int().min(1).max(65535),
  voice:z.string().regex(/^[a-zA-Z0-9_-]{0,64}$/),
  model:z.string().trim().min(1).max(128).optional(),
});
export const voiceSettings = endpoint.partial({port:true,voice:true}).extend({
  enabled: z.boolean(),
  provider: z.string().min(1).default(defaultVoice?.id??'unconfigured'),
  profiles:z.record(z.string(),endpoint).default({}),
  timeoutSeconds: z.int().min(1).max(180).default(60),
});
const unavailable = () => new BridgeError('VOICE_SERVICE', 'Local speech service unavailable.');

const adapters=new Providers<Synthesizer>();
for (const {id,voice} of services.toSorted((a,b)=>Number(!!b.voice?.default)-Number(!!a.voice?.default))) if (voice) adapters.register(id,()=>voice);
export const voiceProtocols=adapters.ids().map(id=>{
  const {usesModel,defaultPort}=adapters.resolve(id)!;
  return {id,usesModel,defaultPort};
});

export function localVoice(file: string, selected?: () => string | undefined): VoiceProvider | undefined {
  let config: z.infer<typeof voiceSettings>;
  try {
    config = voiceSettings.parse(JSON.parse(readFileSync(file,'utf8')));
    if (!config.enabled) return;
    if (!config.voice && !Object.keys(config.profiles).length) throw unavailable();
  } catch {
    console.warn('本机语音配置不可用，继续使用文字回复。');
    return;
  }
  const {timeoutSeconds} = config;
  const choice=()=>selected?.() ?? config.provider;
  // The top-level port belongs to exactly one protocol. Other adapters
  // must opt in with their own endpoint, even if they share a listener.
  const endpointFor=(id:string)=>config.profiles[id] ??
    (id===config.provider && config.port && config.voice
      ? {port:config.port,voice:config.voice,model:config.model} : undefined);
  const providerIds=adapters.ids().filter(id=>!!endpointFor(id)?.voice);
  let busy = false;
  return {
    providerIds,
    available:()=>providerIds.includes(choice()),
    async synthesize(text,signal) {
      signal.throwIfAborted();
      if (busy) throw new BridgeError('VOICE_BUSY','Voice worker is busy.');
      busy = true;
      try {
        const abort = AbortSignal.any([signal,AbortSignal.timeout(timeoutSeconds*1000)]);
        const id=choice();
        const adapter=adapters.resolve(id);
        const profile=endpointFor(id);
        if (!adapter || !profile?.voice) throw unavailable();
        const data = await adapter.render(profile,text,abort,local);
        abort.throwIfAborted();
        if (data.length < 44 || data.toString('latin1',0,4)!=='RIFF' || data.toString('latin1',8,12)!=='WAVE')
          throw unavailable();
        return data;
      } catch {
        signal.throwIfAborted();
        throw unavailable();
      } finally { busy = false; }
    },
  };
}

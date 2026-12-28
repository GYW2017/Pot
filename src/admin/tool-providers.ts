import { BridgeError } from '../shared/errors.js';
import { join } from 'node:path';
import { services,defaultDraw,defaultSearch } from '../harness/service-catalog.js';
import type { Search,SearchSource } from '../harness/service-plugin.js';
import { Providers } from '../harness/providers.js';
import type { Config } from '../harness/contracts.js';
import type { DrawingProvider, DrawingProviders } from '../harness/drawings.js';
import type { ModelRouter } from '../harness/models.js';
import { WebAgent } from '../harness/web.js';
import { local } from './loopback.js';
import { localVoice } from './local-voice.js';

// Provider IDs live only in operator configuration. Neither prompts nor
// model arguments can name an endpoint, change its port or select credentials.
export function toolProviders(root:string, config:Config, router:ModelRouter, enableSearch:boolean,
    content?:import('../harness/content/registry.js').ContentRegistry) {
  const loadVoice=()=>localVoice(join(root,'voice.local.json'),()=>config.tools.providers.reply_voice);
  const loadSearch=()=>{
    const factories=new Map<string,SearchSource>();
    for (const {id,search} of services) if (search) {
      if (factories.has(id)) throw Error('Duplicate search provider.');
      factories.set(id,search(root,local,router));
    }
    return factories;
  };
  let speech=loadVoice(),sources=loadSearch();
  const voice={
    get providerIds(){return speech?.providerIds??[];},
    available:()=>!!speech && speech.available?.()!==false,
    async synthesize(text:string,signal:AbortSignal){
      if (!speech) throw new BridgeError('VOICE_SERVICE','Speech is disabled.');
      return speech.synthesize(text,signal);
    },
  };
  const reload=(kind:'voice'|'search')=>{
    if(kind==='voice') speech=loadVoice();
    else sources=loadSearch();
  };
  const selectedSearch=()=>config.tools.providers.web_research ?? defaultSearch ?? '';
  const searchIds=()=>{
    const tools=router.researchTools('availability');
    if (!tools) return [];
    return [...sources].flatMap(([id,resolve])=>resolve(tools)?[id]:[]);
  };
  const webAgent=enableSearch ? new WebAgent(scope=>{
    const tools=router.researchTools(scope);
    if (!tools) return;
    const id=selectedSearch();
    const resolve=sources.get(id);
    const search:Search|undefined=resolve?.(tools);
    const valid=(direct:boolean)=>(tools.valid?.(direct)??true) &&
      (direct || (id===selectedSearch() && resolve===sources.get(id)));
    return {...tools,search,valid};
  },searchIds,direct=>direct ? !!router.researchTools('availability')?.fetch
    : searchIds().includes(selectedSearch()),content) : undefined;

  const providers=new Providers<DrawingProvider>();
  const named=new Map<string,string>();
  const help:string[]=[];
  let memory:DrawingProviders['memory'];
  for (const {id,draw} of services) {
    if (!draw) continue;
    const bundle=draw(root,router);
    if (bundle.create) providers.register(id,bundle.create);
    if (bundle.memory && memory) throw Error('Ambiguous drawing memory manager.');
    if (bundle.memory) memory=bundle.memory;
    if (bundle.help) help.push(bundle.help([...(bundle.endpoints?.keys()??[])]));
    for (const [model,provider] of bundle.endpoints??[]) {
      const key=id+'.'+model;
      if (named.has(model)) throw Error('Duplicate named drawing endpoint.');
      providers.register(key,()=>provider);
      named.set(model,key);
    }
  }
  const drawings:DrawingProviders={providers,named,memory,help:help.join(''),get defaultId(){return config.tools.providers.draw??defaultDraw;}};
  return {voice,webAgent,drawings,reload};
}

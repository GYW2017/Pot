import { isDeepStrictEqual } from 'node:util';
import { catalog } from '../../plugin/content/catalog.js';
import { contentConfig,defaults,readContentConfig } from './config.js';
import type { Capabilities,ContentPlugin,Resolvers,Senders,ContentModels } from './plugin.js';

const kinds=['image','detail','document','card','audio'] as const;
type Kind=typeof kinds[number];

function resolve(raw:unknown,models:ContentModels|undefined,plugins:readonly ContentPlugin[],
    current?:{config:ReturnType<typeof contentConfig.parse>;providers:Map<string,Capabilities>}) {
  const config=contentConfig.parse(raw);
  const types=new Map(plugins.map(plugin=>[plugin.id,plugin]));
  if (types.size!==plugins.length) throw Error('Duplicate content plugin.');
  const providers=new Map<string,Capabilities>();
  for (const [id,{plugin,options}] of Object.entries(config.providers)) {
    const factory=types.get(plugin);
    if (!factory) throw Error('Unknown content plugin.');
    const prior=current?.providers.get(id);
    providers.set(id,prior && isDeepStrictEqual(current?.config.providers[id],config.providers[id]) ?
      prior : factory.create(options,{models}));
  }
  const choices={} as Record<Kind,string[]>;
  for (const kind of kinds) {
    choices[kind]=[...providers.keys()].filter(id=>!!providers.get(id)?.[kind]);
    const selected=config.resolvers[kind];
    if (selected!==null && !choices[kind].includes(selected)) throw Error('Unsupported content operation.');
  }
  const senderChoices={} as Record<keyof Senders,string[]>;
  for (const kind of ['image','audio','document'] as const) {
    senderChoices[kind]=[...providers.keys()].filter(id=>!!providers.get(id)?.send?.[kind]);
    const id=config.senders?.[kind];
    if (id && !senderChoices[kind].includes(id)) throw Error('Unsupported outgoing operation.');
  }
  return {config,providers,choices,senderChoices};
}

export class ContentRegistry {
  private readonly listeners=new Set<()=>void>();
  private active:ReturnType<typeof resolve>;
  constructor(private readonly models?:ContentModels,raw:unknown=defaults,
      private readonly plugins:readonly ContentPlugin[]=catalog) {
    this.active=resolve(raw,models,plugins);
  }

  get config() { return this.active.config; }
  get senderChoices() { return this.active.senderChoices; }
  sender<K extends keyof Senders>(kind:K) {
    const id=this.config.senders?.[kind];
    return id ? this.active.providers.get(id)?.send?.[kind] : undefined;
  }
  get retryImage() {
    const id=this.config.senders?.image;
    return id ? this.active.providers.get(id)?.retryImage : undefined;
  }
  get choices() { return this.active.choices; }
  controls(plugin:string) { return this.plugins.find(p=>p.id===plugin)?.controls; }
  get<K extends Kind>(kind:K):Resolvers[K]|undefined {
    const id=this.config.resolvers[kind];
    const provider:Partial<Resolvers>|undefined=id ? this.active.providers.get(id) : undefined;
    return provider?.[kind];
  }

  onChange(listener:()=>void) {
    this.listeners.add(listener);
    return ()=>this.listeners.delete(listener);
  }

  // Validate and construct all providers before writing or publishing a change.
  prepare(raw:unknown) {
    const next=resolve(raw,this.models,this.plugins,this.active);
    return ()=>{
      this.active=next;
      for (const listener of this.listeners) listener();
    };
  }
}

export function openContentRegistry(models:ContentModels,file:string,warn:()=>void) {
  try {return new ContentRegistry(models,readContentConfig(file));}
  catch {
    warn();
    return new ContentRegistry(models,{...defaults,providers:{},senders:{audio:null,image:null,document:null},
      resolvers:{image:null,detail:null,document:null,card:null}});
  }
}

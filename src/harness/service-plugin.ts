import type { DrawingMemory,DrawingProvider } from '../shared/drawing.js';
import type { ModelRouter } from './models.js';
import type { ResearchTools } from './web.js';

export type LocalRequest=(port:number,path:string,signal:AbortSignal,json?:object,limit?:number)=>Promise<Buffer>;
export interface VoiceEndpoint {port:number;voice:string;model?:string}
export interface Synthesizer {
  defaultPort:number;
  usesModel:boolean;
  default?:boolean;
  render(config:VoiceEndpoint,input:string,signal:AbortSignal,request:LocalRequest):Promise<Buffer>;
}

export type Search=NonNullable<ResearchTools['search']>;
export type SearchSource=(tools:ResearchTools)=>Search|undefined;
export type DrawBundle={
  create?:()=>DrawingProvider|undefined;
  endpoints?:ReadonlyMap<string,DrawingProvider>;
  memory?:DrawingMemory;
};

// The host passes bounded transports or existing model capabilities, not
// credentials. More than one capability may be provided by one plugin.
export interface ServicePlugin {
  id:string;
  voice?:Synthesizer;
  tasks?:import('./tasks/api.js').TaskFactory;
  defaultFor?:readonly ('draw'|'search')[];
  localSearch?:{defaultPort:number};
  search?:(root:string,request:LocalRequest,models:Pick<ModelRouter,'agentModels'>)=>SearchSource;
  draw?:(root:string,models:Pick<ModelRouter,'drawingProvider'|'agentModels'>)=>DrawBundle;
}

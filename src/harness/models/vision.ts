import type { ModelExecutor } from './executor.js';
import type { RecognitionContext,Recognition } from '../recognition.js';
import type { DetailQuery,Finding } from '../image-query.js';
import { visionFactories } from '../../plugin/content/vision-catalog.js';
import { BridgeError } from '../../shared/errors.js';

export interface VisionPort {
  visionCacheVersion():string;
  describeImage(digest:string,signal:AbortSignal,group?:string,context?:RecognitionContext,maxTokens?:number,previewEdge?:number):
    Promise<Recognition & {samples?:number}>;
  reviewSticker?(digest:string,signal:AbortSignal,scope:string):Promise<import('../recognition.js').StickerReview>;
  inspectImage(digest:string,query:DetailQuery,signal:AbortSignal,scope?:string):Promise<Finding>;
  inspectAlbum(digests:string[],query:DetailQuery,signal:AbortSignal,scope?:string):Promise<Finding[]>;
}
export interface VisionFactory {
  id:string;
  default?:boolean;
  create:(engine:Pick<ModelExecutor,'config'|'assigned'|'run'|'session'>)=>VisionPort;
}

const factories=new Map(visionFactories.map(item=>[item.id,item]));
const defaults=visionFactories.filter(item=>item.default);
if (defaults.length>1 || factories.size!==visionFactories.length) throw Error('Duplicate vision plugin.');

// Legacy programmatic callers use the installed Pi implementation. HTTP
// implementations are resolved independently by the content registry.
export function createVisionModel(engine:Parameters<VisionFactory['create']>[0],id?:string):VisionPort {
  const factory=id===undefined ? defaults[0] : factories.get(id);
  if (factory) return factory.create(engine);
  const unavailable=async():Promise<never>=>{throw new BridgeError('DISABLED','No vision model adapter.');};
  return {visionCacheVersion:()=>'',describeImage:unavailable,inspectImage:unavailable,inspectAlbum:unavailable};
}

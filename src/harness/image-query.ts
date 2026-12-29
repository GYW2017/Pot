import { imageRegion, type ImageRegion } from '../shared/vision-input.js';
import { userText } from '../shared/content.js';
import { z } from 'zod';
import { maxImageBatch } from '../shared/model-contract.js';
import type { AssetRef, Message } from './contracts.js';
import { shortId } from './gate-history.js';

// The model chooses one of this turn's numbered sources. It never specifies a
// file, message ID, cache key or another conversation.
const numbers = z.array(z.int().min(1).max(32)).min(1).max(maxImageBatch)
  .refine(values => new Set(values).size === values.length);
export const imageSelection = z.strictObject({
    source:z.int().positive(),
    region:imageRegion.optional(),
    images:z.union([z.literal('all'),numbers]),
    position:z.enum(['left','right','center','all']).default('all'),
    intent:z.enum(['character','person','text','detail']).default('detail'),
  });
export const imageHint = z.union([z.literal('clarify'),z.literal('invalid'),imageSelection]).nullish().catch(() => 'invalid' as const);
export type ImageHint = z.infer<typeof imageHint>;
export type Finding = { status:'observed'|'candidate'|'unknown'|'ambiguous'|'missing'|'unavailable';
  basis:string; label?:string; position?:string; path?:string; index?:number };
export type Detail = Finding | {
  status:'album'; items:(Finding & {index:number})[]; basis:string; path?:string;
};
export const isImage = (a:AssetRef)=>a.kind==='image'||a.kind.startsWith('image/');

export interface ImageOption {
  source:number;
  from:'current'|'quote'|'recent';
  messageId:string;
  count:number;
  unavailable?:number[];
}
interface Source {
  option:ImageOption;
  message:Message;
  trigger?:Message;
  assets:AssetRef[];
}

export function imageSources(triggers:Message[], recent:Message[], parentOf:(m:Message)=>Message|undefined) {
  const sources:Source[]=[];
  const group=triggers[0]!.groupId;
  function add(message:Message, assets:AssetRef[], from:ImageOption['from'], trigger?:Message) {
    if (message.groupId !== group || !assets.length) return;
    const unavailable=assets.flatMap((asset,i)=>asset.unavailable ? [i+1] : []);
    if (unavailable.length===assets.length) return;
    const option = {source:sources.length+1,from,messageId:shortId(message.id,group),count:assets.length,
      ...(unavailable.length && {unavailable})};
    sources.push({option,message,trigger,assets});
  }
  for (const trigger of triggers) {
    const images=trigger.attachments.filter(isImage);
    const quoted=images.filter(a=>a.quoted);
    const parent=quoted.some(a=>!a.unavailable) ? undefined : parentOf(trigger);
    if (parent) add(parent,parent.attachments.filter(isImage),'quote',trigger);
    else add(trigger,quoted,'quote',trigger);
    add(trigger,images.filter(a=>!a.quoted),'current',trigger);
  }
  // An unresolved reference cannot silently turn into some other recent photo.
  if (!sources.length && !triggers.some(m=>m.unresolvedQuote || m.replyToId || m.attachments.some(isImage))) {
    for (const m of recent.toReversed()) add(m,m.attachments.filter(isImage),'recent');
  }
  return sources;
}

export interface DetailQuery {
  region?:ImageRegion;
  question:string;
  position:'left'|'right'|'center'|'all';
  intent:'character'|'person'|'text'|'detail';
}
export type ImagePlan =
  | { action:'skip'|'clarify'|'invalid'|'missing'|'limit' }
  | { action:'inspect'; message:Message; from:ImageOption['from']; query:DetailQuery;
      selected:{asset:AssetRef;index:number}[] };

export function planImages(sources:Source[], decision:ImageHint, admitted:Message[]):ImagePlan {
  if (decision == null) return {action:'skip'};
  if (typeof decision === 'string') return {action:decision};
  const source=sources[decision.source-1];
  if (!source) return {action:sources.length ? 'invalid' : 'missing'};
  const last=admitted.at(-1)!;
  if (source.message.groupId !== last.groupId || (source.trigger && !admitted.includes(source.trigger))) {
    return {action:'invalid'};
  }
  const {images,position,intent,region}=decision;
  if (images!=='all' && images.some(i=>i>source.assets.length)) return {action:'invalid'};
  const selected=source.assets.map((asset,i)=>({asset,index:i+1}))
    .filter(({asset,index})=>!asset.unavailable && (images==='all'||images.includes(index)));
  if (!selected.length) return {action:'skip'};
  if (region && selected.length!==1) return {action:'invalid'};
  if (selected.length>maxImageBatch) return {action:'limit'};
  const question=admitted.filter(m=>m.userId===last.userId).map(m=>userText(m).replace(/<@[^>]*>|〔@群成员〕/g,'').trim())
    .filter(Boolean).join(' ').slice(0,350);
  return {action:'inspect',message:source.message,from:source.option.from,selected,
    query:{question,position,intent,...(region && {region})}};
}

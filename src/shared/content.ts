import type { AssetRef, IncomingSegment, Message } from './channel.js';

export type MediaSegment = Extract<IncomingSegment, {assetId:string}>;
type BodySegment = Exclude<IncomingSegment, MediaSegment>;

export function mediaType(kind:string):MediaSegment['type'] {
  const family=kind.split('/',1)[0];
  if (family==='image' || family==='video') return family;
  if (family==='voice' || family==='audio' || family==='record') return 'voice';
  return 'file';
}

// A preview is appended only by the adapter, never inferred from a user's
// prose. Count from the end so masking a mention cannot move the boundary.
function bodyPart(part:BodySegment,text:string) {
  if (!part.previewLength) return text;
  const boundary=text.length-part.previewLength-1;
  if (boundary<0 || text[boundary]!==' ') return '';
  return part.type==='card' ? text.slice(boundary+1) : text.slice(0,boundary);
}

// Dereference only at the point of use, including after redaction, withdrawal
// or media expiry. Sensitive source handles are never part of a segment.
export function* contentOf(message: Message): Generator<
  (BodySegment & {text:string}) | (MediaSegment & {asset:AssetRef})
> {
  if (!message.segments) {
    // Older adapters provide only the text and attachment projections.
    if (message.text) yield {type:'text',origin:'author',text:message.text};
    for (const asset of message.attachments) {
      yield {type:mediaType(asset.kind),assetId:asset.id,asset,path:asset.path,
        origin:asset.quoted ? 'quoted' : asset.path ? 'forwarded' : 'author'};
    }
    return;
  }
  const assets=new Map(message.attachments.map(a=>[a.id,a]));
  const rows=new Map(message.embedded?.map(r=>[r.path,r.text]));
  for (const part of message.segments) {
    if ('assetId' in part) {
      const asset=assets.get(part.assetId);
      if (asset && asset.path===part.path && mediaType(asset.kind)===part.type) yield {...part,asset};
    } else {
      const text=part.path ? rows.get(part.path) : message.text;
      if (text!==undefined) yield {...part,text:bodyPart(part,text)};
    }
  }
}

// Only the outer body and its direct parallel content belong to the
// speaker. A quote has a live question at its root and historical children.
// Never infer authorship from a translated display label.
type TextView = Pick<Message,'text'|'segments'|'embedded'>;

function liveText(message:TextView, cards:boolean): string {
  if (!message.segments) return message.text ?? '';
  const rows=new Map(message.embedded?.map(row=>[row.path,row]));
  const parts:string[]=[];
  for (const part of message.segments) {
    if ('assetId' in part) continue;
    const row=part.path ? rows.get(part.path) : undefined;
    if (part.path && row?.kind!=='parallel') continue;
    const authored=part.origin==='author' && (part.type==='text' || part.type==='parallel' ||
      (part.type==='quote' && !part.path));
    if (!authored && !(cards && part.origin==='platform' && part.type==='card')) continue;
    const text=bodyPart(part,row?.text ?? message.text);
    if (text) parts.push(text);
  }
  return parts.join('\n');
}

export const userText=(message:TextView)=>liveText(message,false);
export const sharedText=(message:TextView)=>liveText(message,true);
export const displayText=(message:TextView)=>sharedText(message) || message.text;

export function hasUserText(message:TextView) {
  // A bare @, native face or redaction marker supplies no instruction.
  return /[^@＠\s]/u.test(userText(message).replace(/<@!?[\w-]+>|〔[^〔〕]*〕/gu,''));
}

export function currentAttachment(message:Message, asset:AssetRef) {
  if (asset.quoted || (asset.path && !message.embedded?.some(row=>row.path===asset.path && row.kind==='parallel')))
    return false;
  return !message.segments || message.segments.some(part=>'assetId' in part && part.assetId===asset.id &&
    part.path===asset.path && part.origin==='author' && part.type===mediaType(asset.kind));
}

export function hasCurrentDocument(message:Message) {
  return message.attachments.some(a=>currentAttachment(message,a) &&
    (a.kind==='file' || a.kind.startsWith('application/') || a.kind.startsWith('text/') ||
      message.segments?.some(s=>s.type==='file' && s.assetId===a.id)));
}

export function unsupportedMediaOnly(message:Message) {
  if (!message.attachments?.length || message.replyToId || message.unresolvedQuote || message.quoteSourceId)
    return false;
  if (hasUserText(message) || message.segments?.some(s=>!('assetId' in s) &&
      s.origin!=='placeholder' && s.origin!=='author')) return false;
  if (!message.segments && (message.text?.trim() || message.embedded?.length)) return false;
  return message.attachments.every(a=>currentAttachment(message,a) &&
    (mediaType(a.kind)==='voice' || mediaType(a.kind)==='video'));
}

export function actionSource(message:Message | undefined): message is Message {
  return !!message && !message.isSelf && !message.clipped && hasUserText(message);
}

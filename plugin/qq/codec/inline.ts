import { faceLabel } from '../faces.js';
import { BridgeError } from '../../../shared/errors.js';
import { inlineText } from '../../../shared/reply-content.js';
import type { Segment } from '../../../shared/channel.js';

export type InlinePart =
  | {type:'text';text:string}
  | {type:'mention';target:'all'|'member'}
  | {type:'face';id?:number;text:string};

type Member = (target:'sender'|'mentioned')=>string;
type Kind=InlinePart['type'];
type ContentCodec<K extends Kind> = {
  decode:(raw:string,hasImage:boolean)=>{body:string;part:Extract<InlinePart,{type:K}>};
  encode:(segment:Extract<Segment,{type:K}>,member:Member)=>string | {mention:string};
};

const codecs: {[K in Kind]:ContentCodec<K>} = {
  text:{
    decode:raw=>({body:raw,part:{type:'text',text:raw}}),
    encode:s=>s.text,
  },
  mention:{
    decode:raw=>{
      const id=/^<@!?([\w-]+)>$/i.exec(raw)?.[1] ?? /id=["']([\w-]+)["']/i.exec(raw)?.[1] ?? 'all';
      // Preserve the outer mention syntax only for the command reader.
      return {body:raw.startsWith('<@') ? raw : '<@'+id+'>',
        part:{type:'mention',target:id==='all' ? 'all' : 'member'}};
    },
    encode:({target},member)=>{
      if (target!=='sender' && target!=='mentioned') throw new BridgeError('QQ_DENIED','Invalid mention.');
      return {mention:member(target)};
    },
  },
  face:{
    decode:(raw,hasImage)=>{
      const legacy=/^(?:\[<face,id=|<emoji:)(\d{1,8})/i.exec(raw)?.[1];
      const id=legacy ?? /,\s*faceId\s*=\s*"(\d{1,8})"/i.exec(raw)?.[1];
      const ext=/,\s*ext\s*=\s*"([^"]*)"/i.exec(raw)?.[1] ?? '';
      const text=legacy ? '〔QQ表情 #'+id+'〕' : faceLabel(id ?? '',ext,hasImage);
      return {body:text,part:{type:'face',text,...(id && {id:Number(id)})}};
    },
    encode:s=>{
      if (!Number.isSafeInteger(s.id) || s.id<0 || s.id>99999999)
        throw new BridgeError('QQ_MEDIA','Invalid face ID.');
      // QQ documents <emoji:id> only for channels, not group or C2C sends.
      return inlineText(s)!;
    },
  },
};

const tags=/(<@!?[\w-]{1,80}>|<qqbot-at-user\s+id=["'][\w-]{1,80}["']\s*\/>|<qqbot-at-everyone\s*\/>)|\[<face,id=\d{1,8}\/?>\]|<emoji:\d{1,8}>|<faceType\s*=\s*\d+[^<>\r\n]*>/gi;

export function decodeInline(text:string,hasImage=false) {
  const parts:InlinePart[]=[];
  let position=0;
  const append=(part:InlinePart)=>{if(parts.length<=128)parts.push(part);};
  const body=text.replace(tags,(raw,mention,at:number)=>{
    if (at>position) append(codecs.text.decode(text.slice(position,at),hasImage).part);
    position=at+raw.length;
    const token=codecs[mention?'mention':'face'].decode(raw,hasImage);
    append(token.part);
    return token.body;
  });
  if (position<text.length) append(codecs.text.decode(text.slice(position),hasImage).part);
  return {body,parts};
}

export function encodeInline(segment:Segment,member:Member) {
  switch (segment.type) {
    case 'text': return codecs.text.encode(segment,member);
    case 'face': return codecs.face.encode(segment,member);
    case 'mention': return codecs.mention.encode(segment,member);
    default: throw new BridgeError('QQ_MEDIA','Invalid inline content.');
  }
}

// Protect controls even when split across multiple ordinary text parts.
export function plainText(text:string) {
  return text.replace(/<(?=\s*\/?(?:qqbot-|@|#|emoji:|face(?:Type\s*=|,)))/gi,'＜')
    .replace(/@everyone\b/gi,s=>'＠'+s.slice(1));
}

export function literalMarkdown(text:string) {
  return plainText(text).replace(/[\\`*_{}[\]()#+.!|>~<\-]/g,'\\$&');
}

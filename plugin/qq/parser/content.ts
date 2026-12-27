import { maxEmbeddedText, type EmbeddedMessage, type IncomingSegment } from '../../../shared/channel.js';
import { normalizeFaces } from '../faces.js';
import { safeText, transcript } from '../transcript.js';
import { Attachments } from './attachments.js';
import { parseBody } from './registry.js';
import { element, type Element } from './schema.js';

const maxRows=128;
const labels:Partial<Record<IncomingSegment['type'],string>>={quote:'〔引用消息〕',forward:'〔合并转发〕',parallel:'〔并行消息〕',text:'〔聊天记录〕'};

// All parsers in a single envelope share the same budgets. Traversing a
// nested element cannot create a new trigger, routing identity or grant.
export function parseContent(id:string, root:Element) {
  const media=new Attachments(id);
  const embedded:EmbeddedMessage[]=[];
  const segments:IncomingSegment[]=[];
  let remaining=64, clipped=false;

  function bounded(text:string) {
    if (text.length<=maxEmbeddedText) return text;
    clipped=true;
    return text.slice(0,maxEmbeddedText).replace(/[\uD800-\uDBFF]$/,'');
  }

  function visit(item:Element,path:string,depth:number,scope:'root'|EmbeddedMessage['kind']) {
    const body=parseBody(item);
    const inQuote=scope==='quote' || body.type==='quote';
    let inline:Map<string,IncomingSegment[]> | undefined;
    const bundle=body.composite && body.type!=='card' && transcript(body.text,(at,kind,url)=>{
      const segment=media.add({content_type:kind,url},at,true);
      if (!segment) return;
      inline ??= new Map();
      if (!inline.has(at)) inline.set(at,[]);
      inline.get(at)!.push(segment);
    },path,maxRows-embedded.length-(path ? 1 : 0));
    const type=bundle && !inQuote ? 'forward' : body.type;
    const bodyText=bundle ? (path ? '〔聊天记录〕' : '〔合并转发〕') :
      safeText(normalizeFaces(body.text,!!item.attachments?.length));
    const text=path ? bounded(bodyText) : bodyText;
    const inForward=scope==='forward' || type==='forward' || !!bundle;
    if (path) {
      const kind=inQuote ? 'quote' : type==='forward' ? 'forward' : scope==='parallel' ? 'parallel' : 'message';
      embedded.push({path,kind,text});
    }
    if (text || type!=='text') segments.push({type,...(path && {path}),
      ...((!text || bundle) && {placeholder:true as const})});
    if (!body.composite) return {type,text};
    let offset=0;
    if (bundle) {
      clipped ||= bundle.clipped;
      for (const row of bundle.records) {
        if (embedded.length>=maxRows) { clipped=true; break; }
        row.text=bounded(row.text);
        embedded.push(row);
        segments.push({type:row.kind==='message' ? 'text' : row.kind,path:row.path});
        segments.push(...(inline?.get(row.path) ?? []));
        const head=row.path.slice(path ? path.length+1 : 0).split('.',1)[0];
        offset=Math.max(offset,Number(head));
      }
    }
    for (const raw of item.attachments ?? []) {
      if (media.clipped) break;
      const segment=media.add(raw,path,inQuote || inForward,!!bundle);
      if (segment) segments.push(segment);
    }
    for (const [index,raw] of (item.msg_elements ?? []).entries()) {
      if (depth>=4 || remaining--<=0 || embedded.length>=maxRows) { clipped=true; break; }
      const child=element.safeParse(raw).data ?? {message_type:-1};
      const next=(path ? path+'.' : '')+(index+1+offset);
      visit(child,next,depth+1,inQuote ? 'quote' : inForward ? 'forward' :
        type==='parallel' && (scope==='root' || scope==='parallel') ? 'parallel' : 'message');
    }
    return {type,text};
  }

  const {text,type}=visit(root,'',0,'root');
  const fallback=type==='text' && !embedded.length ? '' : labels[type] ?? '';
  return {text:text || fallback,type,segments,embedded,media,clipped:clipped || media.clipped};
}

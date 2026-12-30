import { publicPage } from '../../shared/web-contract.js';
import { isGroup, maxQuoteDepth } from '../../shared/channel.js';
import { redactCredentials } from '../../shared/sensitive-text.js';
import { boundedText } from '../gate-summary.js';
import { shortId,type BackgroundMessage,type GateHistory } from '../gate-history.js';
import type { Message } from '../contracts.js';

export interface AmbientRow {
  id:string;userId:string;isSelf?:true;text?:string;image?:string;media?:string[];replyToId?:string;
  embedded?:{path:string;kind:string;text:string}[];clipped?:true;
}

// Background is evidence only. Keep the sentence surrounding a public link
// but no URL, download handle, tool argument, or private credential.
function safe(raw:string|undefined,bytes:number) {
  if (!raw || /(?:\/draw\s+auth\b|\/update\s+personality\b|〔凭据已移除〕)/iu.test(raw)) return;
  const text=redactCredentials(raw).replace(/(?:https?:\/\/|data:)[^\s，。！？]+/giu,value=>{
    const page=publicPage.safeParse(value).data;
    return page ? '〔站点 '+new URL(page).hostname+'〕' : '〔链接〕';
  }).trim();
  if (!text || text==='〔链接〕' || /(?:rkey|token)=|〔凭据已移除〕/iu.test(text)) return;
  return boundedText(text,bytes);
}

function project(m:BackgroundMessage):AmbientRow|undefined {
  const text=safe(m.text,512);
  const media=(m.attachments??[]).filter(a=>!a.quoted).flatMap(a=>{
    const description=safe(a.description,192);
    return description ? [{kind:a.kind,description}] : [];
  }).slice(0,4);
  const remaining=maxQuoteDepth-(m.quoteDepth??0);
  const depths=new Map<string,number>();
  let siblings=0,quotes=0;
  const embedded=m.embedded?.flatMap(r=>{
    const parent=r.path.slice(0,Math.max(0,r.path.lastIndexOf('.')));
    const depth=(depths.get(parent)??0)+Number(r.kind==='quote');
    depths.set(r.path,depth);
    if (depth>remaining) return [];
    const text=safe(r.text,128);
    if (!text) return [];
    if (r.kind==='quote') {
      if (quotes>=remaining) return [];
      quotes++;
    } else {
      if (siblings>=3) return [];
      siblings++;
    }
    return [{path:r.path,kind:r.kind,text}];
  }).slice(0,m.quoteDepth ? 3+remaining : 3);
  if (!text && !media.length && !embedded?.length) return;
  const first=media[0];
  return {id:m.id,userId:m.userId,isSelf:m.isSelf||undefined,replyToId:m.replyToId,text,
    ...(media.length===1 && first?.kind.startsWith('image') ? {image:first.description} :
      media.length ? {media:media.map(item=>item.description)} : {}),
    ...(embedded?.length && {embedded}),...(m.clipped && {clipped:true as const})};
}

// Drop older optional rows one at a time. Never split a UTF-8 or JSON value.
export function fitAmbient(rows:AmbientRow[]|undefined,budget:number) {
  if (!rows?.length) return;
  let start=0;
  while (start<rows.length && Buffer.byteLength(JSON.stringify(rows.slice(start)))>budget) start++;
  return start<rows.length?rows.slice(start):undefined;
}

const linkedBytes=2048;

// Spend space in priority order, then restore arrival order. Share the
// reserved space between multiple direct quotes before admitting guesses.
function fitLinked(rows:AmbientRow[],direct:Set<string>,chain:Set<string>) {
  if (!rows.length) return;
  const kept=new Map<string,AmbientRow>();
  let remaining=linkedBytes-2;
  const quotes=rows.filter(row=>direct.has(row.id));
  const ancestors=rows.filter(row=>chain.has(row.id) && !direct.has(row.id)).reverse();
  // Share the remaining space down the chain before admitting gate hints.
  quotes.push(...ancestors.splice(0,Math.max(0,maxQuoteDepth-quotes.length)));
  const others=[...ancestors,...rows.filter(row=>!chain.has(row.id)).reverse()];
  for (const [i,row] of [...quotes,...others].entries()) {
    const slots=Math.max(1,quotes.length-i);
    const space=Math.floor((remaining-(slots-1))/slots);
    let item=row;
    let bytes=Buffer.byteLength(JSON.stringify(item));
    if (bytes>space && chain.has(row.id)) {
      // Keep at least the outer sentence or the first available excerpt.
      const {id,userId,replyToId,text,image,media,embedded}=row;
      const base={id,userId,isSelf:row.isSelf,replyToId,clipped:true as const};
      const limit=space-Buffer.byteLength(JSON.stringify(base))-64;
      if (limit<=0) continue;
      const snippet=boundedText(text ?? image ?? media?.[0] ?? embedded?.[0]?.text ?? '',limit);
      if (!snippet) continue;
      item=text ? {...base,text:snippet} : image ? {...base,image:snippet} :
        media ? {...base,media:[snippet]} : {...base,embedded:[{...embedded![0]!,text:snippet}]};
      bytes=Buffer.byteLength(JSON.stringify(item));
    }
    if (bytes>space) continue;
    kept.set(row.id,item);
    remaining-=bytes+1;
  }
  return kept.size ? rows.flatMap(row=>kept.get(row.id)??[]) : undefined;
}

export function backgroundFor(gate:GateHistory|undefined,main:GateHistory|undefined,
    triggers:Message[],related:readonly string[],excluded:ReadonlySet<string>,
    {limit,ageMs,kib,extended=false}:{limit:number;ageMs:number;kib:number;extended?:boolean}) {
  const last=triggers.at(-1)!;
  if (!gate || !isGroup(last.groupId)) return {};
  const ref=(s:string)=>shortId(s,last.groupId);
  const current=new Set(triggers.map(m=>ref(m.id)));
  // Search a bounded second window for gaps across our own replies.
  const context=gate.before(last,(extended ? limit*2 : limit)+current.size,[],related,triggers);
  if (!context.length) return {};
  const known=main?.retainedIds();
  // A raw reply ID may point forward within a noncontiguous batch. Only
  // edges resolved before their own trigger qualify as quoted evidence.
  const direct=new Set(context.filter(row=>row.quoteDepth===1).map(row=>row.id));
  const chain=new Set(context.filter(row=>row.quoteDepth).map(row=>row.id));
  const pinned=new Set([...related,...chain,...context.filter(row=>row.related).map(row=>row.id)]);
  const ambient:AmbientRow[]=[],linked:AmbientRow[]=[];
  let stopped=false;
  for (const row of context.toReversed()) {
    if (current.has(row.id) || excluded.has(row.id)) continue;
    const selected=pinned.has(row.id);
    if (row.isSelf || known?.has(row.id)) {
      stopped=!extended;
      // A self reply is not ambient chatter, but may be a missing link.
      if (known?.has(row.id) || (!chain.has(row.id) && !row.related)) continue;
    }
    const age=last.timestamp-row.timestamp*1000;
    if (!selected && (stopped || !kib || age<0 || age>ageMs || ambient.length>=limit)) continue;
    const item=project(row);
    if (item) (selected?linked:ambient).unshift(item);
  }
  return {recentAmbient:fitAmbient(ambient,kib*1024),linkedContext:fitLinked(linked,direct,chain),
    contextPins:[...pinned].filter(id=>!excluded.has(id))};
}

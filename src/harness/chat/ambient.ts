import { publicPage } from '../../shared/web-contract.js';
import { isGroup } from '../../shared/channel.js';
import { redactCredentials } from '../../shared/sensitive-text.js';
import { boundedText } from '../gate-summary.js';
import { shortId,type BackgroundMessage,type GateHistory } from '../gate-history.js';
import type { Message } from '../contracts.js';

export interface AmbientRow {
  id:string;userId:string;text?:string;image?:string;media?:string[];replyToId?:string;
  embedded?:{kind:string;text:string}[];clipped?:true;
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
  const embedded=m.embedded?.slice(0,3).flatMap(r=>{
    const text=safe(r.text,128);
    return text?[{kind:r.kind,text}]:[];
  });
  if (!text && !media.length && !embedded?.length) return;
  const first=media[0];
  return {id:m.id,userId:m.userId,replyToId:m.replyToId,text,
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
function fitLinked(rows:AmbientRow[],direct:Set<string>) {
  if (!rows.length) return;
  const kept=new Map<string,AmbientRow>();
  let remaining=linkedBytes-2;
  const quotes=rows.filter(row=>direct.has(row.id));
  const others=rows.filter(row=>!direct.has(row.id)).reverse();
  for (const [i,row] of [...quotes,...others].entries()) {
    const slots=Math.max(1,quotes.length-i);
    const space=Math.floor((remaining-(slots-1))/slots);
    let item=row;
    let bytes=Buffer.byteLength(JSON.stringify(item));
    if (bytes>space && direct.has(row.id)) {
      // Keep at least the outer sentence or the first available excerpt.
      const {id,userId,replyToId,text,image,media,embedded}=row;
      const base={id,userId,replyToId,clipped:true as const};
      const limit=space-Buffer.byteLength(JSON.stringify(base))-64;
      if (limit<=0) continue;
      const snippet=boundedText(text ?? image ?? media?.[0] ?? embedded?.[0]?.text ?? '',limit);
      if (!snippet) continue;
      item=text ? {...base,text:snippet} : image ? {...base,image:snippet} :
        media ? {...base,media:[snippet]} : {...base,embedded:[{kind:embedded![0]!.kind,text:snippet}]};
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
  const direct=new Set(triggers.flatMap(m=>m.replyToId?[ref(m.replyToId)]:[]));
  const roots=[...direct,...related];
  // Search a bounded second window for gaps across our own replies.
  const context=gate.before(last,(extended ? limit*2 : limit)+current.size,roots);
  if (!context.length) return {};
  const known=main?.retainedIds();
  const byId=new Map(context.map(row=>[row.id,row]));
  // Reserve explicit roots first, even if the first root has a long chain.
  const pinned=new Set(direct);
  for (const root of roots) {
    let id:string|undefined=root;
    for(let depth=0;depth<4 && id && pinned.size<direct.size+8;depth++) {
      pinned.add(id);
      id=byId.get(id)?.replyToId;
    }
  }
  const ambient:AmbientRow[]=[],linked:AmbientRow[]=[];
  let stopped=false;
  for (const row of context.toReversed()) {
    if (current.has(row.id) || excluded.has(row.id)) continue;
    if (row.isSelf || known?.has(row.id)) {stopped=!extended;continue;}
    const selected=pinned.has(row.id);
    const age=last.timestamp-row.timestamp*1000;
    if (!selected && (stopped || !kib || age<0 || age>ageMs || ambient.length>=limit)) continue;
    const item=project(row);
    if (item) (selected?linked:ambient).unshift(item);
  }
  return {recentAmbient:fitAmbient(ambient,kib*1024),linkedContext:fitLinked(linked,direct),
    contextPins:[...new Set([...related,...pinned].filter(id=>!excluded.has(id)))]};
}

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

export function backgroundFor(gate:GateHistory|undefined,main:GateHistory|undefined,
    triggers:Message[],related:readonly string[],limit:number,kib:number,excluded:ReadonlySet<string>) {
  const last=triggers.at(-1)!;
  if (!gate || !isGroup(last.groupId)) return {};
  const ref=(s:string)=>shortId(s,last.groupId);
  const current=new Set(triggers.map(m=>ref(m.id)));
  const links=triggers.flatMap(m=>m.replyToId?[ref(m.replyToId)]:[]);
  const context=gate.before(last,Math.min(limit,8)+current.size,[...links,...related]);
  if (!context.length) return {};
  const known=main?.retainedIds();
  const byId=new Map(context.map(row=>[row.id,row]));
  const pinned=new Set<string>();
  for (const root of [...links,...related]) {
    let id:string|undefined=root;
    for(let depth=0;depth<4 && id && pinned.size<8;depth++) {
      if (pinned.has(id)) break;
      pinned.add(id);
      id=byId.get(id)?.replyToId;
    }
  }
  const ambient:AmbientRow[]=[],linked:AmbientRow[]=[];
  let stopped=false;
  for (const row of context.toReversed()) {
    if (!row.userId || current.has(row.id) || excluded.has(row.id)) continue;
    if (row.isSelf || known?.has(row.id)) {stopped=true;continue;}
    const selected=pinned.has(row.id);
    const age=last.timestamp-row.timestamp*1000;
    if (!selected && (stopped || !kib || age<0 || age>120000 || ambient.length>=Math.min(limit,8))) continue;
    const item=project(row);
    if (item) (selected?linked:ambient).unshift(item);
  }
  return {recentAmbient:fitAmbient(ambient,kib*1024),linkedContext:fitAmbient(linked,2048)};
}

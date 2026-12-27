import { boundedText } from './gate-summary.js';

// A caption arriving after a model saw an empty attachment slot can be sent
// as a turn-local update. The stored row remains the complete source of truth.
// Never preserve an older version of edited text, metadata or a removed caption.
interface Row {
  bytes: number;
  json: string;
  seq: number;
  late?: LateCaptions;
}

export interface LateCaptions {
  base: string;
  baseBytes: number;
  positions: number[];
  update: string;
  overhead: number;
}

export function lateCaptions(json: string, previous: string | number[]): LateCaptions | undefined {
  const current = JSON.parse(json);
  if (!current.attachments?.length) return;
  const old = typeof previous === 'string' ? JSON.parse(previous) : undefined;
  const positions: number[] = [];
  const captions: { index: number; description: string }[] = [];
  for (const [i,asset] of current.attachments.entries()) {
    if (typeof asset.description !== 'string' || !asset.description) continue;
    if (Array.isArray(previous) ? !previous.includes(i) : old?.attachments?.[i]?.description !== undefined) continue;
    positions.push(i);
    captions.push({index:i+1,description:asset.description});
    delete asset.description;
  }
  if (!positions.length) return;
  const base = JSON.stringify(current);
  if (typeof previous === 'string' && base !== previous) return;
  const update = JSON.stringify({id:current.id,captions});
  // The descriptions are moved, not copied. Account for the new envelope
  // in both the UTF-8 estimate and the escaped JSONL frame.
  const overhead = Math.max(0, Buffer.byteLength(JSON.stringify(base)) +
    Buffer.byteLength(JSON.stringify(update)) - Buffer.byteLength(JSON.stringify(json))) + 4;
  return {base,baseBytes:Buffer.byteLength(base)+1,positions,update,overhead};
}

// Select the window using the original sizes. A delayed caption alone must
// not push a full window across its next block boundary. Keep current turns
// and oversized transcripts inline so their ordinary clipping rules apply.
export function captionPrefix<T extends Row>(rows:T[],start:number,headroom:number,rowLimit:number) {
  let stable:T[]|undefined;
  const updates=new Map<string,string>();
  let remaining=headroom-32;
  for (const [i,row] of rows.entries()) {
    if (row.seq>=start || remaining<=0) break;
    const late=row.late;
    if (!late || late.baseBytes>rowLimit || late.overhead>remaining) continue;
    remaining-=late.overhead;
    stable??=rows.slice();
    stable[i]={...row,json:late.base,bytes:late.baseBytes};
    updates.set(late.base,late.update);
  }
  if (!stable) return;
  return {
    rows:stable,
    tail(messages:string[],tail:string,past:number,kib:number) {
      // Only visible, unmodified rows may contribute attachment details.
      const history=messages.slice(0,past);
      const envelope=Buffer.byteLength('{"messages":[],"mediaUpdates":[]}');
      let left=kib ? kib*1024-envelope-history.reduce((sum,json)=>sum+Buffer.byteLength(json)+1,0) : Infinity;
      const visible:string[]=[];
      for (const json of history.toReversed()) {
        let update=updates.get(json);
        if (!update || left<=0) continue;
        if (Buffer.byteLength(update)+1>left) {
          const short=JSON.parse(update);
          const captions=short.captions;
          short.captions=[];
          short.clipped=true;
          let space=left-Buffer.byteLength(JSON.stringify(short))-1;
          for (const {index,description} of captions) {
            const cost=Buffer.byteLength(JSON.stringify({index,description:''}))+1;
            if (space<=cost) break;
            const text=boundedText(description,space-cost);
            if (!text) break;
            short.captions.push({index,description:text});
            space-=cost+Buffer.byteLength(JSON.stringify(text))-2;
          }
          if (!short.captions.length) continue;
          update=JSON.stringify(short);
        }
        left-=Buffer.byteLength(update)+1;
        visible.unshift(update);
      }
      return visible.length ? tail.slice(0,-1) + ',"mediaUpdates":[' + visible.join(',') + ']}' : tail;
    },
  };
}

import { maskMentions, redactCredentials } from '../shared/sensitive-text.js';
import { maxQuoteDepth } from '../shared/channel.js';
import { sourceKey } from '../shared/storage.js';
import { randomUUID } from 'node:crypto';
import { fitQuotes, missingQuotes, type TurnQuote } from './quote-context.js';
import { MessageLinks, shortId } from './message-links.js';
import { z } from 'zod';
import { BridgeError, type TokenUsage } from '../shared/errors.js';
import { maxFrameBytes } from '../shared/model-contract.js';
import { mediaMaxAge } from '../shared/media.js';
import { historicalLimit, historyWindow, recoverLinks, type HistoryWindow } from './history-window.js';
import { lateCaptions, captionPrefix, type LateCaptions } from './late-captions.js';
import { mediaDeadline } from './media-retention.js';
import type { Message, Trigger } from './contracts.js';
import { savedTopics, TopicInterest } from './topic-interest.js';

import { boundedText, digestHistory, type Compaction, type GateSummary } from './gate-summary.js';

export { shortId };

// Gate rows contain short IDs and whole-second timestamps. Do not expose
// the wire projection as a routable Message or a live attachment source.
export type BackgroundMessage=Pick<Message,'id'|'userId'|'isSelf'|'timestamp'|'text'|'replyToId'|'clipped'|'embedded'> & {
  attachments?:Pick<Message['attachments'][number],'description'|'kind'|'quoted'>[];
  quoteDepth?:number;
  related?:true;
};

// Allow room for the JSONL envelope and any escaped model name.
const frameBytes = maxFrameBytes - 4096;
const threshold = 0.9;
const overhead = 128;
function prefix(summary?: GateSummary, window?: {omitted:number; linked:number; excerpts:string}) {
  const covered = window ? window.omitted + window.linked : 0;
  if (!summary && !covered) return '{"messages":[';
  return '{"historySummary":' + JSON.stringify({
    covered: (summary?.covered ?? 0) + covered,
    text: summary?.text ?? window?.excerpts,
    excerpts: summary && window?.excerpts || undefined,
  }) + ',"messages":[';
}

function escapedBytes(value: string) {
  return Buffer.byteLength(JSON.stringify(value)) - 2;
}

function encode(message: Message, seq: number, text = message.text, minimal = false) {
  const expires = mediaDeadline(message);
  const ref = (id: string) => shortId(id, message.groupId);
  const id = ref(message.id);
  const timestamp = Math.floor(message.timestamp / 1000);
  const reply=message.replyToId ? ref(message.replyToId) : undefined;
  const source=message.quoteSourceId ? ref(message.quoteSourceId) : undefined;
  const json = JSON.stringify({
    id, userId: minimal ? undefined : ref(message.userId),
    senderName: minimal ? undefined : message.senderName,
    timestamp: minimal ? undefined : timestamp,
    isSelf: message.isSelf || undefined,
    repliesToBot: message.repliesToBot,
    mentionedBot: message.mentionedBot || undefined,
    unresolvedQuote: message.unresolvedQuote,
    replyToId: minimal ? undefined : reply,
    embedded: minimal ? undefined : message.embedded,
    clipped: message.clipped || (minimal && message.embedded ? true : undefined),
    attachments: !minimal && message.attachments.length
      ? message.attachments.map(a => ({
        kind: a.kind, id: ref(a.id), description: a.description, quoted: a.quoted, path:a.path,
      })) : undefined,
    text,
  });
  const self = message.isSelf ? {id, timestamp} : undefined;
  return { seq, id, json, self, reply, source, expires, bytes: Buffer.byteLength(json) + 1, wire: escapedBytes(json) + 1 };
}

type Row = ReturnType<typeof encode> & {late?:LateCaptions};

// Walk backwards so a reference can only resolve to an earlier arrival.
// Shared ancestors get the shortest distance from any of the roots.
function quoteRows(rows:readonly Row[],end:number,roots:readonly string[],anchors:readonly Row[]=[]) {
  const wanted=new Map(roots.map(id=>[id,1]));
  const pending=new Set(anchors.filter(row=>row.reply));
  const linked=new Map<Row,number>();
  for (let i=end-1;i>=0 && (wanted.size || pending.size);i--) {
    const row=rows[i]!;
    const depth=wanted.get(row.id);
    if (depth) {
      wanted.delete(row.id);
      linked.set(row,depth);
      if (row.reply && depth<maxQuoteDepth)
        wanted.set(row.reply,Math.min(depth+1,wanted.get(row.reply)??Infinity));
    }
    // Activate each edge at its own child, including references between
    // noncontiguous triggers. A later message cannot satisfy an older edge.
    if (pending.delete(row) && row.reply) wanted.set(row.reply,1);
  }
  return linked;
}

type Supplement = Record<string,unknown> & {
  archivedQuotes?:TurnQuote[];
  linkedContext?:{id:string}[];
  recentAmbient?:{id:string}[];
};

type Checkpoint = { first: number; last: number; tokens: number };
export type Timeline = 'interest' | 'main';
const savedTimeline = z.strictObject({
  version: z.literal(1), mode: z.enum(['interest','main']),
  session: z.uuidv4(), compact: z.uuidv4(),
  summary: z.object({
    covered: z.int().nonnegative(), text: z.string().max(4096),
    media: z.strictObject({until:z.int().nonnegative(),fallback:z.string().max(4096)}).optional(),
  }).optional(),
  rows: z.array(z.string()),
  media: z.array(z.tuple([z.int().nonnegative(), z.int().nonnegative()])).optional(),
  // Only the original blank positions, never a second copy of the captions.
  late:z.array(z.tuple([z.int().nonnegative(),z.array(z.int().nonnegative())])).optional(),
  // Host-only quote links must survive a restart without entering model input.
  sources:z.array(z.tuple([z.int().nonnegative(),z.string().min(1).max(13)])).optional(),
  topics: savedTopics.optional(),
});

// Only used when the current triggers alone exceed the remaining budget. Keep valid JSON
// and all trigger IDs, clipping text at Unicode boundaries, never the serialized object.
function fit(message: Message, seq: number, budget: number): Row {
  let row = encode(message, seq, '');
  if (row.bytes > budget) {
    // Prefer a small, labelled image hint over dropping a whole album along
    // with a large quoted transcript. Keep a share for the outer question.
    const image = message.attachments.find(a => a.description && !a.path && !a.quoted &&
      (a.kind === 'image' || a.kind.startsWith('image/')));
    const reduced: Message = { ...message, embedded: undefined, clipped: true, attachments: [] };
    if (image) {
      reduced.attachments.push({...image, description: boundedText(image.description!, Math.floor(budget/4))});
      if (encode(reduced,seq,'').bytes > budget * 0.8) reduced.attachments = [];
    }
    message = reduced;
    row = encode(message,seq,'');
  }
  const minimal = row.bytes > budget;
  if (minimal) row = encode(message, seq, '', true);
  if (row.bytes > budget) throw new BridgeError('CONTEXT_LIMIT', 'Gate trigger metadata exceeds the token budget.');
  let lo = 0, hi = Math.min(message.text.length, budget);
  while (lo < hi) {
    const n = Math.ceil((lo + hi) / 2);
    const text = message.text.slice(0, n).replace(/[\uD800-\uDBFF]$/, '');
    const next = encode(message, seq, text, minimal);
    if (next.bytes > budget) hi = n - 1;
    else { row = next; lo = n; }
  }
  return row;
}

/** One ordered timeline per conversation. Only the final selector changes between batches. */
export class GateHistory {
  private nextExpiry = Infinity;
  readonly topics?: TopicInterest;
  cacheSessionId: string;
  compactSessionId: string;
  private readonly redacted = new WeakSet<Row>();
  readonly restored: number;
  private latestArrival = 0;
  private readonly overtaken = new WeakSet<Message>();
  constructor(private readonly mode: Timeline = 'interest', saved?: unknown,
      private readonly changed?: (timeline: GateHistory) => void) {
    const state = saved === undefined ? undefined : savedTimeline.parse(saved);
    if (mode === 'interest') this.topics = new TopicInterest(state?.topics);
    this.cacheSessionId = state?.session ?? randomUUID();
    this.compactSessionId = state?.compact ?? randomUUID();
    this.restored = state?.rows.length ?? 0;
    if (!state) return;
    if (state.mode !== mode) throw new Error('Unexpected timeline role');
    this.summary = state.summary;
    if (this.summary) {
      this.summary.text=maskMentions(redactCredentials(this.summary.text));
      if (this.summary.media) this.summary.media.fallback=maskMentions(redactCredentials(this.summary.media.fallback));
    }
    this.nextExpiry = this.summary?.media?.until ?? Infinity;
    // Restore only the already serialized model prefix. No triggers, pending
    // tasks, attachments with download URLs, or per-request evidence are replayed.
    const deadlines = new Map(state.media);
    const sources = new Map(state.sources);
    const late = new Map(state.late);
    for (const saved of state.rows) {
      // Older snapshots can contain unfiltered text. Preserve the serialized
      // prefix exactly unless a user-visible field needs redaction.
      let sanitized=false;
      const data=JSON.parse(saved,(key,value)=>{
        if (typeof value!=='string' || !['text','description','sender','senderName'].includes(key)) return value;
        const clean=maskMentions(redactCredentials(value));
        if (clean!==value) sanitized=true;
        return clean;
      });
      const json=sanitized ? JSON.stringify(data) : saved;
      const bytes = Buffer.byteLength(json) + 1;
      const wire = escapedBytes(json) + 1;
      if (this.wire + wire > frameBytes) throw new Error('Invalid timeline');
      if (typeof data?.text !== 'string') throw new Error('Invalid timeline');
      const self = data.isSelf ? { id: data.id as string, timestamp: data.timestamp as number } : undefined;
      const expires = !self && data.attachments?.length
        ? Math.min(Date.now() + mediaMaxAge, deadlines.get(this.seq) ?? (data.timestamp ?? 0) * 1000 + mediaMaxAge)
        : undefined;
      if (expires !== undefined) this.nextExpiry = Math.min(this.nextExpiry, expires);
      const source=sources.get(this.seq);
      const reply=typeof data.replyToId==='string' ? data.replyToId : undefined;
      const positions=late.get(this.seq);
      const row:Row = { seq: ++this.seq, id:data.id as string, json, self, reply, source, expires, bytes, wire };
      if (data.withdrawn===true) this.redacted.add(row);
      if (positions) row.late=lateCaptions(json,positions);
      this.wire += row.wire;
      this.rows.push(row);
    }
  }

  snapshot() {
    this.expireMedia();
    const media = this.rows.flatMap((r, i) => r.expires === undefined ? [] : [[i,r.expires]]);
    const late=this.rows.flatMap((r,i)=>r.late ? [[i,r.late.positions] as [number,number[]]] : []);
    const sources=this.rows.flatMap((r,i)=>r.source ? [[i,r.source] as [number,string]] : []);
    return { version: 1, mode: this.mode, session: this.cacheSessionId, compact: this.compactSessionId,
      ...(sources.length && {sources}),...(late.length && {late}),
      media: media.length ? media : undefined,
      summary: this.summary, topics: this.topics?.snapshot(), rows: this.rows.map(row => row.json) };
  }

  get nextMediaExpiry() { return this.nextExpiry; }

  expireMedia(now = Date.now()) {
    if (now < this.nextExpiry) return;
    this.contentRevision++;
    if (this.summary?.media && this.summary.media.until <= now) {
      this.summary = { covered:this.summary.covered, text:this.summary.media.fallback };
    }
    this.nextExpiry = this.summary?.media?.until ?? Infinity;
    for (const row of this.rows) {
      if (row.expires === undefined) continue;
      if (row.expires > now) {
        this.nextExpiry = Math.min(this.nextExpiry, row.expires);
        continue;
      }
      // Expiry also applies to outstanding read views sharing this row.
      const data = JSON.parse(row.json);
      delete data.attachments;
      row.json = JSON.stringify(data);
      row.expires = undefined;
      row.late = undefined;
      row.bytes = Buffer.byteLength(row.json) + 1;
      row.wire = escapedBytes(row.json) + 1;
    }
    this.wire = this.rows.reduce((sum,r) => sum + r.wire,0);
    this.checkpoint = undefined;
    this.changed?.(this);
  }

  retainedIds() { return new Set(this.rows.map(r=>r.id)); }

  // Reuse the authorized gate prefix (including restored rows). Only parse
  // the bounded suffix and selected ancestors, never later arrivals.
  before(message:Message,count:number,roots:readonly string[],related:readonly string[]=[],triggers?:Message[]) {
    this.expireMedia();
    const anchor=this.records.get(message);
    if (!anchor) return [];
    const end=anchor.seq-(this.rows[0]?.seq??Infinity);
    if (end<=0 || this.rows[end]!==anchor) return [];
    const selected=new Set(this.rows.slice(Math.max(0,end-count),end));
    const anchors=triggers?.flatMap(m=>this.records.get(m)??[]);
    const quotes=anchors ? quoteRows(this.rows,end+1,[],anchors) : quoteRows(this.rows,end,roots);
    const hints=quoteRows(this.rows,end,related);
    for (const row of quotes.keys()) selected.add(row);
    for (const row of hints.keys()) selected.add(row);
    return [...selected].sort((a,b)=>a.seq-b.seq).flatMap(row=>{
      const entry=JSON.parse(row.json);
      if (quotes.has(row)) entry.quoteDepth=quotes.get(row);
      else if (hints.has(row)) entry.related=true;
      return entry.withdrawn || !entry.userId ? [] : [entry as BackgroundMessage];
    });
  }

  // Search only the prefix visible at this turn. Explicit reply links can
  // reach beyond a busy chat's recent window without parsing every message.
  priorReplies(message: Message, quoted?: string, reference?: string) {
    const row = this.records.get(message);
    if (!row) return [];
    const end = row.seq - (this.rows[0]?.seq ?? Infinity);
    if (this.rows[end] !== row) return [];
    const found = [];
    for (let i = end - 1; i >= 0; --i) {
      const self = this.rows[i]!.self;
      if (!self) continue;
      if (!found.length || self.id === quoted || self.id === reference) found.push(self);
      if (self.id === quoted || (!quoted && (!reference || self.id === reference))) break;
    }
    return found.reverse();
  }

  // A delayed reply must see the original turn, even after a newer request
  // has compacted the live history. Media expiry still applies to both.
  private followUpSession?: string;
  fork(triggers: Message[]) {
    const view = new GateHistory(this.mode, {
      version:1,mode:this.mode,session:this.followUpSession ??= randomUUID(),
      compact:randomUUID(),summary:this.summary,rows:[],
    });
    view.rows = this.rows.slice();
    view.nextExpiry = this.nextExpiry;
    view.wire = this.wire;
    view.seq = this.seq;
    for (const trigger of triggers) {
      view.records.set(trigger,this.records.get(trigger)!);
      if (this.overtaken.has(trigger)) view.overtaken.add(trigger);
    }
    return view;
  }

  // A delayed batch must not read an already-processed, later @ turn.
  admit(batch:Message[], arrival:number) {
    if(arrival<this.latestArrival)this.overtaken.add(batch[0]!);
    this.latestArrival=Math.max(this.latestArrival,arrival);
    // A private Main turn may wait for the rest of this same utterance.
    for(const m of batch) if (!this.records.has(m)) this.append(m);
  }

  private readonly records = new WeakMap<Message, Row>();
  contains(message:Message) { return this.records.has(message); }
  private rows: Row[] = [];
  private seq = 0;
  private wire = 0;
  private checkpoint?: Checkpoint;
  private contentRevision = 0;
  private summary?: GateSummary;
  private compactions = 0;
  private refined = 0;
  private clips = 0;
  private latest = 0;
  private lastInput?: number;
  private lastMessages = 0;
  private lastOmitted = 0;

  append(message: Message) {
    this.expireMedia();
    const row = encode(message, ++this.seq);
    if (row.expires !== undefined) this.nextExpiry = Math.min(this.nextExpiry,row.expires);
    this.records.set(message, row);
    this.rows.push(row);
    this.wire += row.wire;
    this.boundPending();
    this.changed?.(this);
  }

  // At most one contiguous raw suffix follows the digest. Even under admission
  // pressure retain an extractive summary; pending triggers still own their originals.
  private boundPending() {
    if (this.wire <= frameBytes) return;
    let n = 0, remaining = this.wire;
    while (n < this.rows.length - 1 && remaining > frameBytes/2) remaining -= this.rows[n++]!.wire;
    if (n) this.fold(n,4096);
  }

  private fold(n:number, maxBytes:number) {
    const retired = this.rows.splice(0,n);
    const result = digestHistory(this.summary,retired,maxBytes);
    this.summary = result.summary;
    this.checkpoint = undefined;
    this.compactions++;
    this.wire = this.rows.reduce((sum,row) => sum + row.wire,0);
    this.changed?.(this);
    return result;
  }

  includeQuoteSources(ids:Set<string>) {
    for (const row of this.rows) if (row.source && ids.has(row.id)) ids.add(row.source);
  }

  collectLinks(links:MessageLinks) {
    for (const row of this.rows) links.add(row.id,row.reply,row.source);
  }

  // Long message IDs are already abbreviated in saved timelines. Both
  // representations derive from the same room-scoped digest.
  collectHidden(group:string,keys:ReadonlySet<string>,roots:Map<string,string>) {
    for (const row of this.rows) {
      // A skipped parent can survive only on an edge, including the
      // host-only quote source that is never part of the model payload.
      for (const id of [row.id,row.reply,row.source]) {
        if (!id || id.length>12) continue;
        const key=sourceKey(group,id);
        if (keys.has(key)) roots.set(key,id);
      }
    }
  }

  withdraw(group:string,messageId:string,related?:ReadonlySet<string>) {
    const id=shortId(messageId,group);
    if (!related) {
      const links=new MessageLinks();
      this.collectLinks(links);
      related=links.descendants([id]);
    }
    return this.withdrawLinked(new Set([id]),related);
  }

  withdrawLinked(roots:ReadonlySet<string>,related:ReadonlySet<string>) {
    const missing=new Set(roots);
    let changed=false;
    for (const row of this.rows) {
      missing.delete(row.id);
      if (!related.has(row.id) || this.redacted.has(row)) continue;
      changed=true;
      this.redacted.add(row);
      row.json=JSON.stringify({id:row.id,text:'〔消息已撤回〕',clipped:true,withdrawn:true});
      row.reply=undefined;
      row.source=undefined;
      row.self=undefined;
      row.expires=undefined;
      row.late=undefined;
      row.bytes=Buffer.byteLength(row.json)+1;
      row.wire=escapedBytes(row.json)+1;
    }
    // A compacted digest cannot reliably separate one speaker's contribution.
    // A retained row, including a tombstone from an earlier attempt,
    // cannot also belong to the older compacted prefix.
    if (!changed && (!this.summary || !missing.size)) return false;
    this.contentRevision++;
    if (missing.size) this.summary=undefined;
    this.wire=this.rows.reduce((sum,row)=>sum+row.wire,0);
    this.checkpoint=undefined;
    this.cacheSessionId=randomUUID();
    this.compactSessionId=randomUUID();
    this.followUpSession=undefined;
    this.changed?.(this);
    return true;
  }

  // Preserve the measured prefix only for additions to empty caption slots.
  // Corrections to previously visible content always invalidate it.
  refresh(message: Message) {
    this.expireMedia();
    const previous = this.records.get(message);
    if (!previous || this.redacted.has(previous)) return;
    const row:Row = encode(message, previous.seq);
    if (row.expires !== undefined) this.nextExpiry = Math.min(this.nextExpiry,row.expires);
    if(row.json===previous.json)return;
    this.records.set(message, row);
    const index = previous.seq - (this.rows[0]?.seq ?? Infinity);
    if (this.rows[index] !== previous) return;
    if (row.seq<=this.latest || previous.late)
      row.late=lateCaptions(row.json,previous.late?.base ?? previous.json);
    this.contentRevision++;
    this.rows[index] = row;
    this.wire += row.wire - previous.wire;
    if (this.checkpoint && row.seq <= this.checkpoint.last) {
      if (row.late) this.checkpoint.tokens+=Math.max(0,row.bytes-previous.bytes);
      else this.checkpoint=undefined;
    }
    this.boundPending();
    this.changed?.(this);
  }

  stats() {
    return {
      messages:this.lastMessages, omitted:this.lastOmitted, retained:this.rows.length, restored:this.restored, inputTokens:this.lastInput,
      compactions:this.compactions, summarized:this.summary?.covered ?? 0,
      refined:this.refined, clippedBatches:this.clips,
    };
  }

  prepare(system: string, kind: Trigger, triggers: Message[], limit: number, output: number, supplemental?:Supplement, window?:HistoryWindow) {
    this.expireMedia();
    const selected = triggers.map(m => this.records.get(m)!);
    const start = selected[0]!.seq;
    const end = selected.at(-1)!.seq;
    const ids = triggers.map(m => shortId(m.id, m.groupId));
    const {archivedQuotes,...fields}=supplemental??{};
    const tail = '],' + JSON.stringify({kind,triggerIds:ids,...fields}).slice(1);
    const reserve = output + overhead + Buffer.byteLength(tail);
    const cold = limit - reserve - Buffer.byteLength(system);
    const wireLimit = frameBytes - escapedBytes(system) - escapedBytes(tail);
    if (cold <= 0) throw new BridgeError('CONTEXT_LIMIT', 'Gate instructions exceed the token budget.');
    const summaryBytes = Math.min(4096,Math.floor(cold/8));

    // An @ can overtake an older batch. A digest overlapping any trigger must
    // never be included in that request, or it could reveal later arrivals.
    const first = this.rows[0]?.seq ?? Infinity;
    const detached = start < first || this.overtaken.has(triggers[0]!);
    const stale = end < this.latest;
    this.latest = Math.max(this.latest,end);
    let rows = detached ? selected : this.rows.slice(0,end-first+1);
    let history = detached ? undefined : this.summary;
    const previous = this.checkpoint;
    const warm = !detached && previous && previous.first === first && previous.last <= end ? previous : undefined;
    let tokens = warm?.tokens ?? Buffer.byteLength(system + prefix(history));
    let wire = escapedBytes(prefix(history));
    for (const row of rows) {
      if (!warm || row.seq > warm.last) tokens += row.bytes;
      wire += row.wire;
    }

    let compaction: Compaction | undefined;
    let reusable = !detached && !stale;
    const pressure = tokens + reserve >= limit * threshold || wire >= wireLimit * threshold;
    const references=triggers.flatMap(m=>[m.replyToId,m.quoteSourceId].flatMap(id=>id?[shortId(id,m.groupId)]:[]));
    if (!detached && references.length) {
      const pins=new Set(window?.pins);
      for (const row of quoteRows(rows,rows.length,[],selected).keys()) pins.add(row.id);
      if (pins.size) window={...(window??{kib:0,keep:0}),pins:[...pins]};
    }
    const earlier=pressure && !detached && (references.length || window?.pins?.length)
      ? rows.slice(0,start-first) : [];
    let recovered:string[]=[];
    if (pressure && !detached && start > first) {
      // Budget changed prefixes from UTF-8 bytes. Preserve a recent suffix plus
      // all triggers, including noncontiguous ones separated by direct requests.
      const target = Math.floor(cold/4);
      let size = 0, cut = rows.length;
      while (cut && size + rows[cut-1]!.bytes <= target) size += rows[--cut]!.bytes;
      const older = start-first;
      cut = Math.min(older, Math.max(cut,Math.ceil(older/2)));
      if (stale) {
        history = digestHistory(history,rows.slice(0,cut),summaryBytes).summary;
      } else {
        const {summary,source} = this.fold(cut,summaryBytes);
        history = summary;
        if (source) compaction = {
          source,
          refine: text => {
            // Keep the local digest on cancellation, bad output or a newer rotation.
            if (this.summary === summary && text.trim()) {
              summary.text = boundedText(redactCredentials(text.trim()),summaryBytes);
              this.refined++;
              this.changed?.(this);
            }
            return render();
          },
        };
      }
      rows = rows.slice(cut);
    }

    // After rotating, bound the entire new prefix without relying on a measurement
    // of the old one. Reserve enough JSON space for either summary representation.
    if (pressure || detached) {
      const summaryCost = history ? summaryBytes + 96 : 0;
      const available = Math.min(cold, Math.floor(wireLimit/2)) - summaryCost - 16;
      if (available <= 0) throw new BridgeError('CONTEXT_LIMIT', 'No room for gate triggers.');
      if (rows.reduce((n,row)=>n+row.bytes,0) > available) {
        const share = Math.floor(available / selected.length);
        rows = selected.map((row,i)=>row.bytes <= share ? row : fit(triggers[i]!,row.seq,share));
        reusable = false;
        this.clips++;
      }
      if (earlier.length) {
        const left=available-rows.reduce((n,row)=>n+row.bytes,0);
        recovered=recoverLinks(earlier,rows,Math.min(2048,left),references,window?.pins??[]);
        if (recovered.length) reusable=false;
      }
    }
    const remaining = Math.min(limit-reserve-tokens,wireLimit-wire);
    const captions = pressure || detached ? undefined :
      captionPrefix(rows,start,remaining,historicalLimit(window?.kib??0));
    const projected = captions?.rows ?? rows;
    let view = window && !detached ? historyWindow(projected,start,window,references) : undefined;
    if (view) {
      // An extract must not turn an already bounded request into an overflow.
      const windowCost = Buffer.byteLength(prefix(history,view)) - Buffer.byteLength(prefix(history));
      const saved = projected.reduce((n,row) => n+row.bytes,0) -
        view.messages.reduce((n,json) => n+Buffer.byteLength(json)+1,0);
      if (saved <= windowCost + 64) view = undefined;
      else reusable = false; // A window measurement cannot price the full timeline.
    }
    const messages = view?.messages ?? projected.map(row => row.json);
    if (recovered.length) messages.unshift(...recovered);
    const past = recovered.length + rows.findIndex(row => row.seq === start) - (view?.omitted ?? 0);
    const updated = captions?.tail(messages,tail,past,window?.kib??0) ?? tail;
    const body = messages.join(',') + updated;
    const chains = (() => {
      if (!archivedQuotes?.length) return [];
      const visible=new Map<string,string>();
      const include=(id:string)=>visible.set(id.length>12?id:sourceKey(triggers[0]!.groupId,id),id);
      if (view) for (const id of view.ids) include(id);
      else for (const row of projected) include(row.id);
      for (const json of recovered) include(JSON.parse(json).id);
      for (const row of fields.linkedContext??[]) include(row.id);
      for (const row of fields.recentAmbient??[]) include(row.id);
      const unresolved=new Set(ids.filter((_,i)=>!triggers[i]!.replyToId));
      return missingQuotes(archivedQuotes,visible,unresolved);
    })();
    function render() {
      const content=prefix(history,view)+body;
      if (!chains.length) return content;
      // A warm checkpoint prices the prefix in tokens. On cold turns and
      // after rotation count actual UTF-8 bytes, including a refined digest.
      const spare=warm && !pressure ? remaining-(Buffer.byteLength(updated)-Buffer.byteLength(tail))
        : limit-output-overhead-Buffer.byteLength(system)-Buffer.byteLength(content);
      const wireSpare=frameBytes-escapedBytes(system)-escapedBytes(content);
      const quotes=fitQuotes(chains,Math.min(spare,Math.floor(wireSpare/2)));
      return quotes ? content.slice(0,-1)+',"archivedQuotes":'+JSON.stringify(quotes)+'}' : content;
    }
    // A concurrent edit can invalidate or amend the previous measurement.
    const revision=this.contentRevision;
    const record = (usage?: TokenUsage) => {
      const input = usage && usage.input + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
      this.lastMessages = messages.length;
      this.lastOmitted = view?.omitted ?? 0;
      this.lastInput = input || undefined;
      if (reusable && revision===this.contentRevision && input && end >= this.latest && this.rows[0] === rows[0] && this.summary === history) {
        this.checkpoint = { first:rows[0]!.seq,last:end,tokens:input };
      }
    };
    const historyLayout = past > 0 && limit >= 16384 ? {past, linked:recovered.length+(view?.linked??0)} : undefined;
    return {system,content:render(),sourceIds:triggers.map(m=>m.id),triggerIds:ids,record,compaction,historyLayout};
  }
}

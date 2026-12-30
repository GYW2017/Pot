import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fingerprint, gifInfo, imageLimit, imageType, readImage } from '../bridge/image-file.js';
import { BridgeError } from '../shared/errors.js';
import { maxImageBatch } from '../shared/model-contract.js';
import { mediaMaxHours } from '../shared/media.js';
import type { Detail, ImagePlan, Finding } from '../harness/image-query.js';
import type { Config, Message } from '../harness/contracts.js';
import type { Prepare } from '../harness/ports.js';
import { mediaDeadline } from '../harness/media-retention.js';
import { RecognitionContext, recognitionScope, stickerReview, type StickerReview, type Recognition } from '../harness/recognition.js';
import { ContentRegistry } from '../harness/content/registry.js';
import type { Resolvers,ContentModels } from '../harness/content/plugin.js';
import { IdleCache,hour } from '../shared/idle-cache.js';
import { ImageSummaries } from './image-summaries.js';
import { SingleFlight } from '../network/single-flight.js';
import { downloadImage, type QQImage } from '../plugin/qq/images.js';

type Item = { size:number;created:number;lastUsed:number;retryAt?:number;failedBy?:Resolvers['image'] };
export type ImageView = { path?:string; frames?: number; samples?: number; digest?: string; summary: string; reused?: boolean };

async function atomic(path: string, data: Buffer | string) {
  const tmp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(tmp, data, {flag:'wx',mode:0o600});
    await rename(tmp, path);
  } finally {
    await rm(tmp, {force:true});
  }
}

// Original bytes and completed descriptions are content-addressed. Recognition history
// is partitioned by conversation. No raw QQ identifiers or signed URLs go to disk.
export class ImageCache {
  onOriginal?: (message: Message, assetId: string, digest: string) => void;
  private readonly items = new Map<string, Item>();
  private readonly leftovers = new Map<string,number>();
  private readonly contexts = new Map<string, RecognitionContext>();
  private readonly pending = new Map<string, SingleFlight<string, string>>();
  // Keys are the scoped, normalized messages held by the bounded message store.
  private readonly bindings = new WeakMap<Message,Map<string,string>>();
  private readonly originals = new WeakMap<Message, SingleFlight<string, Buffer>>();
  private readonly writes = new Map<string,Promise<Item>>();
  private readonly details:IdleCache<string,Finding[]>;
  private readonly reviews:IdleCache<string,StickerReview>;
  private reviewing=new SingleFlight<string,StickerReview>();
  private readonly syncReviewer:()=>void;
  private readonly captions:IdleCache<string,string>;
  private readonly summaries:ImageSummaries;
  private readonly content:ContentRegistry;
  private readonly unsubscribe:()=>void;
  private readonly counters = { recognized:0, reused:0, failed:0, detailCalls:0, detailHits:0, detailFailures:0 };
  private bytes = 0;
  private warning = '';
  private cleanup?: NodeJS.Timeout;
  private cleanupAt = Infinity;
  private closed = false;
  private readonly lifetime: number;
  private reserved=0;

  constructor(private readonly root: string, private readonly limits: Config['imageCache'],
      content:ContentRegistry|ContentModels, private readonly download = downloadImage) {
    this.content=content instanceof ContentRegistry ? content : new ContentRegistry(content);
    this.lifetime = Math.min(limits.hours, mediaMaxHours) * hour;
    mkdirSync(root, {recursive:true,mode:0o700});
    if (!lstatSync(root).isDirectory()) throw new Error('Invalid image cache.');
    const files=readdirSync(root);
    const {cacheHours}=this.content.config;
    this.details=new IdleCache(cacheHours.detail*hour);
    this.reviews=new IdleCache(cacheHours.detail*hour);
    this.captions=new IdleCache(cacheHours.image*hour);
    this.summaries=new ImageSummaries(root,files,cacheHours.image*hour,
      ()=>{this.warning='部分图片摘要无法读取或保存。';},
      (scope,digest)=>{
        const ctx=this.contexts.get(scope);
        ctx?.forget('image',digest);
        if (!ctx?.stats().records) this.contexts.delete(scope);
      });
    for (const [digest,row] of this.summaries.values()) {
      if (row.scope) this.context(row.scope).remember('image',digest,row.summary);
    }
    let selected=this.content.get('image');
    let reviewer=this.content.get('detail');
    let generation=reviewer?.reviewGeneration?.();
    this.syncReviewer=()=>{
      const nextReviewer=this.content.get('detail');
      const nextGeneration=nextReviewer?.reviewGeneration?.();
      if (reviewer!==nextReviewer || generation!==nextGeneration) {
        // A verdict authorizes publication. Never reuse it or join a request
        // from a previous reviewer, including after switching A -> B -> A.
        this.reviews.clear();
        this.reviewing=new SingleFlight();
        reviewer=nextReviewer;
        generation=nextGeneration;
      }
    };
    this.unsubscribe=this.content.onChange(()=>{
      this.syncReviewer();
      const hours=this.content.config.cacheHours;
      this.details.setTime(hours.detail*hour);
      this.reviews.setTime(hours.detail*hour);
      this.captions.setTime(hours.image*hour);
      this.summaries.setTime(hours.image*hour);
      if (selected!==this.content.get('image')) {
        this.pending.clear();
        selected=this.content.get('image');
      }
    });
    const originals:[string,Item][]=[];
    for (const file of files) {
      if (/^[a-f0-9]{64}\.(?:bin|json)\.[a-f0-9-]{36}\.tmp$/.test(file)) {
        const stat=lstatSync(join(root,file));
        if (stat.isFile()) this.leftovers.set(file,Math.min(Date.now(),stat.mtimeMs)+this.lifetime);
        continue;
      }
      if (!/^[a-f0-9]{64}\.bin$/.test(file)) continue;
      const st=lstatSync(join(root,file));
      if (!st.isFile()) continue;
      const created=Math.min(st.mtimeMs,Date.now());
      if (st.size>imageLimit) { rmSync(join(root,file),{force:true}); continue; }
      originals.push([file.slice(0,64),{size:st.size,created,lastUsed:created}]);
      this.bytes+=st.size;
    }
    for (const [id,item] of originals.sort((a,b)=>a[1].created-b[1].created)) this.items.set(id,item);
    this.prune();
  }

  private schedule(at: number) {
    if (this.closed || this.cleanupAt <= at) return;
    clearTimeout(this.cleanup);
    this.cleanupAt = at;
    this.cleanup = setTimeout(() => {
      this.cleanupAt = Infinity;
      try { this.prune(); }
      catch {
        this.warning = '图片缓存清理失败，请检查本机存储。';
        this.schedule(Date.now()+60000);
      }
    }, Math.max(1, Math.ceil(at - Date.now()))).unref();
  }

  private context(scope: string) {
    let context = this.contexts.get(scope);
    if (!context) {
      context = new RecognitionContext(this.content.get('image')?.session?.(scope));
      this.contexts.set(scope,context);
    }
    return context;
  }

  imageReady() { return !!this.content.get('image')?.ready(); }
  detailReady() { return !!this.content.get('detail')?.ready(); }

  close() {
    this.closed=true;
    this.unsubscribe();
    clearTimeout(this.cleanup);
    this.summaries.close();
    this.details.clear();
    this.reviews.clear();
    this.captions.clear();
    this.contexts.clear();
  }

  snapshot() {
    return { ...this.counters, ready:this.imageReady(), detailReady:this.detailReady(), resolver:this.content.config.resolvers.image, cacheHours:this.content.config.cacheHours,
      summaries:this.summaries.size, details:this.details.size, files:this.items.size, bytes:this.bytes, hours:this.lifetime / 3600000, warning:this.warning,
      contexts:Array.from(this.contexts, ([label,context]) => ({ label,...context.stats() })) };
  }

  private prune(incoming = 0) {
    const now=Date.now();
    const max=this.limits.maxMiB*1024*1024;
    const overBudget=()=>this.bytes+this.reserved+incoming>max;
    if (this.cleanupAt>now && this.cleanupAt!==Infinity && !overBudget()) return;
    for (const [file,until] of this.leftovers) {
      if (now<until) { this.schedule(until); continue; }
      const path=join(this.root,file);
      if (lstatSync(path,{throwIfNoEntry:false})?.isFile()) rmSync(path,{force:true});
      this.leftovers.delete(file);
    }
    const remove=(digest:string,item:Item)=>{
      rmSync(join(this.root,digest+'.bin'),{force:true});
      this.pending.delete(digest);
      this.items.delete(digest);
      this.bytes-=item.size;
    };
    // Originals are in admission order. A read affects byte-pressure eviction
    // only, never their fixed media deadline.
    for (const [digest,item] of this.items) {
      if (item.created+this.lifetime>now) { this.schedule(item.created+this.lifetime); break; }
      remove(digest,item);
    }
    if (overBudget()) {
      for (const [digest,item] of [...this.items].sort((a,b)=>a[1].lastUsed-b[1].lastUsed)) {
        if (!overBudget()) break;
        if (!this.pending.has(digest) && !this.writes.has(digest)) remove(digest,item);
      }
    }
    if (overBudget()) throw Error('Cache is full.');
  }

  async read(digest: string) {
    this.prune();
    const item=this.items.get(digest);
    if (!item) throw new Error('Expired image.');
    item.lastUsed=Date.now();
    return readImage(this.root, digest);
  }

  private async store(bytes:Buffer,digest:string) {
    if (this.closed || bytes.length>imageLimit) throw Error('Image unavailable.');
    const existing = this.writes.get(digest);
    if (existing) return existing;
    const write = this.storeOnce(bytes, digest);
    this.writes.set(digest, write);
    try { return await write; } finally { this.writes.delete(digest); }
  }

  private async storeOnce(bytes:Buffer,digest:string) {
    if (this.cleanupAt <= Date.now()) this.prune();
    let item = this.items.get(digest);
    if (!item || !existsSync(join(this.root,digest+'.bin'))) {
      if (item) { this.items.delete(digest); this.bytes -= item.size; }
      this.prune(bytes.length);
      this.reserved+=bytes.length;
      try { await atomic(join(this.root,digest+'.bin'),bytes); }
      finally { this.reserved-=bytes.length; }
      item = { size:bytes.length, created:Date.now(), lastUsed:Date.now() };
      this.items.set(digest,item);
      this.bytes += bytes.length;
      this.schedule(item.created + this.lifetime);
    }
    item.lastUsed=Date.now();
    return item;
  }

  // Outgoing drawings and newly quoted originals need bytes, not a vision call.
  // An archive link never renews the lifetime of the original. Keep gaps in an
  // album so the second image cannot accidentally become the first.
  archivedImages(source: Message, digests: (string | undefined)[]) {
    this.prune();
    const files = new Map<string, string>();
    const attachments = digests.map((digest, index) => {
      const id = 'quote-' + index;
      if (digest && this.items.has(digest)) files.set(id, digest);
      return {id, kind: 'image'};
    });
    if (!files.size) return;
    const message = {...source, id:'archive-' + source.id, text:'', segments:undefined, attachments};
    this.bindings.set(message, files);
    return message;
  }

  async rememberDrawing(bytes:Buffer) {
    if(!imageType(bytes))throw new Error('Invalid drawing');
    const digest=fingerprint(bytes);
    await this.store(bytes,digest);
    return digest;
  }

  private cachedSummary(groupId: string, digest: string) {
    return this.captions.get(recognitionScope(groupId)+':'+digest) ?? this.summaries.get(digest)?.summary;
  }

  cachedSticker(groupId:string, bytes:Buffer):Recognition|undefined {
    if (!this.content.get('image')) return;
    const digest=fingerprint(bytes);
    const summary=this.cachedSummary(groupId,digest);
    const item=this.summaries.peek(digest);
    if (summary && item?.sticker && item.summary===summary) return {summary,sticker:item.sticker};
  }

  // The library also checks this guard immediately before committing a file.
  reviewGuard() {
    this.syncReviewer();
    const batch=this.reviewing;
    return ()=>{
      this.syncReviewer();
      return !this.closed && batch===this.reviewing;
    };
  }

  // Only a separately verified original can produce a verdict. The caption
  // cache contains candidates, never reviews. No group text goes to a reviewer.
  async reviewSticker(message:Message,digest:string,signal:AbortSignal,allowed=()=>true) {
    const resolver=this.content.get('detail');
    const item=this.items.get(digest),asset=message.attachments[0];
    if (!item || !asset || message.attachments.length!==1) return;
    const currentReviewer=this.reviewGuard();
    const current=()=>currentReviewer() && this.content.get('detail')===resolver &&
      this.bindings.get(message)?.get(asset.id)===digest && this.items.get(digest)===item &&
      item.created+this.lifetime>Date.now();
    signal.throwIfAborted();
    if (!current() || !allowed() || !resolver?.reviewSticker || !resolver.ready()) return;
    const scope=recognitionScope(message.groupId);
    const key=scope+':'+digest;
    const cached=this.reviews.get(key);
    if (cached) return cached;
    const result=await this.reviewing.run(key,signal,async shared=>{
      shared.throwIfAborted();
      if (!current()) throw new BridgeError('IMAGE_UNAVAILABLE','Sticker source expired.');
      const source={digest,read:async()=>(await this.read(digest)).bytes};
      const raw=await resolver.reviewSticker!(source,shared,scope);
      shared.throwIfAborted();
      return stickerReview.parse(raw);
    });
    signal.throwIfAborted();
    if (!current() || !allowed()) return;
    this.reviews.set(key,result);
    return result;
  }

  cachedDrawing(groupId: string, bytes: Buffer) {
    return this.cachedSummary(groupId, fingerprint(bytes));
  }

  // The caption model has seen the request. Keep its visual summary scoped to
  // this room, separate from globally reusable image-only vision results.
  async bindDrawing(message: Message, bytes: Buffer): Promise<Prepare | undefined> {
    const asset = message.attachments[0];
    if (!asset || !message.isSelf) return;
    try {
      const digest = await this.rememberDrawing(bytes);
      this.bindings.set(message, new Map([[asset.id, digest]]));
      if (asset.description) {
        this.captions.set(recognitionScope(message.groupId)+':'+digest,asset.description);
        return;
      }
      // No visual result from Main. Defer to the ordinary recognition queue
      // without keeping the full image alive or delaying delivery.
      return async (current, signal) => {
        signal.throwIfAborted();
        const cached = this.cachedSummary(current.groupId, digest);
        if (cached) {
          asset.description = cached;
          return;
        }
        if (!this.content.get('image')?.ready()) return;
        const { bytes } = await this.read(digest);
        signal.throwIfAborted();
        const summary = await this.sharedRecognition(current.groupId, bytes, digest, signal);
        signal.throwIfAborted();
        asset.description = summary;
      };
    } catch {
      this.warning = '成图缓存失败，已发送的配文和摘要仍保留在会话中。';
    }
  }

  async original(message:Message,id:string,sources:QQImage[]|undefined,signal:AbortSignal) {
    signal.throwIfAborted();
    mediaDeadline(message);
    if(!message.attachments.some(a=>a.id===id))return;
    const digest=this.bindings.get(message)?.get(id);
    if (digest) {
      const {bytes} = await this.read(digest);
      signal.throwIfAborted();
      return bytes;
    }
    let loading = this.originals.get(message);
    if (loading?.has(id)) return loading.run(id, signal);
    const source = sources?.find(s => s.id === id);
    if (!source) return;
    if (!loading) this.originals.set(message, loading = new SingleFlight());
    return loading.run(id, signal, async shared => {
      const bytes = await this.download(source, shared);
      shared.throwIfAborted();
      const key = await this.rememberDrawing(bytes);
      shared.throwIfAborted();
      let files = this.bindings.get(message);
      if (!files) this.bindings.set(message, files = new Map());
      files.set(id, key);
      this.onOriginal?.(message, id, key);
      return bytes;
    });
  }

  // Share in-flight work only inside a conversation, never its cancellation across rooms.
  private async sharedRecognition(
    groupId: string, bytes: Buffer, digest: string, signal: AbortSignal, group?: string,
  ) {
    const resolver=this.content.get('image');
    if (!resolver?.ready()) throw Error('Image resolver unavailable.');
    let pending = this.pending.get(digest);
    if (!pending) this.pending.set(digest, pending = new SingleFlight());
    try {
      return await pending.run(groupId, signal, shared =>
        this.recognize(resolver, bytes, digest, shared, recognitionScope(groupId), group));
    } finally {
      if (!pending.size && this.pending.get(digest) === pending) this.pending.delete(digest);
    }
  }

  private async recognize(resolver:Resolvers['image'], bytes: Buffer, digest: string, signal: AbortSignal, scope: string, group?: string) {
    const item=await this.store(bytes,digest);
    signal.throwIfAborted();
    const cached=this.summaries.get(digest);
    if (cached) return cached.summary;
    if (item.retryAt && item.retryAt>Date.now() && item.failedBy===resolver) throw Error('Image cooldown.');
    const context=this.context(scope);
    try {
      const result=await resolver.describe({digest,read:async()=>bytes},signal,context,group);
      const samples=result.samples ?? 1;
      const summary = (samples === 1 && (gifInfo(bytes)?.frames ?? 0) > 1
        ? '〔动图仅识别静态画面〕' + result.summary : result.summary).slice(0,480);
      signal.throwIfAborted();
      if (this.closed || item!==this.items.get(digest) || item.created+this.lifetime<=Date.now())
        throw Error('Recognition expired.');
      this.counters.recognized++;
      if (this.content.get('image')===resolver && !this.summaries.peek(digest)) {
        context.remember('image',digest,summary);
        this.contexts.set(scope,context);
        await this.summaries.put(digest,{summary,scope,samples,sticker:result.sticker});
      }
      return summary;
    } catch (err) {
      if (!signal.aborted && this.content.get('image')===resolver) {
        item.retryAt=Date.now()+300000;
        item.failedBy=resolver;
      }
      throw err;
    } finally {
      if (!context.stats().records && this.contexts.get(scope)===context) this.contexts.delete(scope);
    }
  }

  async detail(current:Message, plan:Extract<ImagePlan,{action:'inspect'}>,signal:AbortSignal,
      report:(via:'cache'|'model',count:number)=>void,sessionScope?:string):Promise<Detail> {
    const resolver=this.content.get('detail');
    if (!resolver) return {status:'unavailable',basis:'当前不支持原图补查。'};
    const missing:Finding={status:'missing',basis:'无法在当前会话定位原图，请重新引用或发送图片。'};
    const {message,query,selected}=plan;
    mediaDeadline(message);
    if (message.groupId!==current.groupId || !selected.length ||
        selected.some(({asset})=>!message.attachments.includes(asset))) return missing;
    if (selected.length > maxImageBatch) return {status:'unavailable',basis:'请求图片过多。'};
    const candidates=selected.map(({asset,index})=>({
      asset,index,digest:this.bindings.get(message)?.get(asset.id),
    }));
    this.prune();
    // Keep source positions even for duplicate or unavailable originals. Only the
    // ordered list of distinct available files is sent to the recognition model.
    const digests = [...new Set(candidates.flatMap(({digest}) =>
      digest && this.items.has(digest) && existsSync(join(this.root,digest+'.bin')) ? [digest] : []))];
    if(!digests.length)return missing;
    if (digests.reduce((n,d) => n + this.items.get(d)!.size, 0) > imageLimit) {
      return {status:'unavailable',basis:'原图合计超过 32 MiB，请指定编号或分组发送。'};
    }
    const key=createHash('sha256').update(JSON.stringify(['detail-v2',current.groupId,digests,
      query.question,query.position,query.intent,query.region,selected.map(({index,asset})=>[index,asset.path])])).digest('hex');
    try {
      signal.throwIfAborted();
      let results = this.details.get(key);
      if (results) {
        this.counters.detailHits++;
        report('cache',digests.length);
      } else {
        this.counters.detailCalls++;
        report('model',digests.length);
        const scope=recognitionScope(current.groupId);
        if (!resolver.ready()) throw Error('Detail unavailable.');
        const images=digests.map(digest=>({digest,read:async()=>(await this.read(digest)).bytes}));
        results=await resolver.inspect(images,query,signal,sessionScope??scope);
        signal.throwIfAborted();
        if (this.closed || results.length!==digests.length ||
            digests.some(d=>(this.items.get(d)?.created ?? -Infinity)+this.lifetime<=Date.now()))
          throw Error('Recognition expired.');
        if (this.content.get('detail')===resolver) this.details.set(key,results);
      }
      const items = candidates.map(({asset,digest,index}) => {
        const finding = digest ? results[digests.indexOf(digest)] : undefined;
        return {...(finding ?? missing), path:asset.path, index};
      });
      if(items.length === 1) return items[0]!;
      return {status:'album',basis:'按原消息图片顺序逐张核对。',items};
    } catch(err) {
      signal.throwIfAborted();
      this.counters.detailFailures++;
      if (!resolver.ready()) throw err;
      if (err instanceof BridgeError && err.code==='IMAGE_REGION_UNSUPPORTED')
        return {status:'unavailable',basis:'当前外置 Pi 桥不支持区域裁剪，需要更新桥接程序。'};
      return {status:'unavailable',basis:'原图补查失败，不能确认具体细节。'};
    }
  }

  async enrich(message: Message, sources: QQImage[], signal: AbortSignal, group: string | undefined,
      report: (view: ImageView) => void, recognized?:(bytes:Buffer,result:Recognition)=>void) {
    mediaDeadline(message);
    // Different groups can run concurrently after permission checks and deduplication.
    for (const source of sources) {
      signal.throwIfAborted();
      const asset = message.attachments.find(a => a.id === source.id);
      if (!asset) continue;
      if (!this.content.get('image') && !this.content.get('detail')) {
        asset.description='当前不支持解析图片';
        report({summary:asset.description,path:asset.path});
        continue;
      }
      let digest: string | undefined;
      try {
        const bytes = await this.original(message, source.id, [source], signal);
        signal.throwIfAborted();
        if (!bytes) throw new Error('Image unavailable.');
        const type = imageType(bytes);
        if (!type) throw new Error('Unsupported image.');
        asset.kind = type;
        digest = fingerprint(bytes);
        this.prune();
        const frames = type === 'image/gif' ? gifInfo(bytes)?.frames : undefined;
        const old = this.summaries.peek(digest);
        // Only the old single-frame GIF descriptions need a one-time upgrade.
        if (frames && frames > 1 && old?.summary && !old.samples) {
          this.summaries.delete(digest);
        }
        const resolver=this.content.get('image');
        if (!resolver) {
          asset.description='当前不支持解析图片';
          report({digest,summary:asset.description,frames,path:asset.path});
          continue;
        }
        const cached=this.cachedSummary(message.groupId,digest);
        const reused=!!cached || !!this.pending.get(digest)?.has(message.groupId);
        if (!reused && !resolver.ready()) {
          report({digest,summary:'原图已缓存，图片解析器未就绪。',frames,path:asset.path});
          continue;
        }
        const summary = cached ?? await this.sharedRecognition(message.groupId, bytes, digest, signal, group);
        signal.throwIfAborted();
        asset.description = summary;
        if (reused) this.counters.reused++;
        const item=this.summaries.peek(digest);
        if (item?.sticker && item.summary===summary) recognized?.(bytes,{summary,sticker:item.sticker});
        report({digest,summary,reused,frames,samples:item?.samples,...(asset.path && {path:asset.path})});
      } catch (err) {
        signal.throwIfAborted();
        this.counters.failed++;
        const code = err instanceof BridgeError ? err.code : undefined;
        report({digest:digest && this.items.has(digest) ? digest : undefined, path:asset.path,
          summary:code ? '识别失败 · ' + code : '图片不可用，已跳过识别。'});
        if (this.content.get('image')?.ready()===false ||
            code==='CANCELLED' || code==='QQ_DENIED' || code==='TOOL_POLICY_CHANGED') throw err;
      }
    }
  }
}

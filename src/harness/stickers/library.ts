import { containsCredentials } from '../../shared/sensitive-text.js';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import type { Message, StickerProvider, StickerChoice } from '../contracts.js';
import type { RepeatedImage } from '../stickers.js';
import { InputError } from '../../shared/errors.js';
import { hash, sourceKey } from '../../shared/storage.js';
import { gifInfo } from '../../bridge/image-file.js';
import { animatedPng, fingerprint, imageType, stillWebp } from '../../shared/media.js';
import { isGroup } from '../../shared/channel.js';
import { StickerFiles, inspectSticker, forDelivery, type InspectedImage } from './files.js';
import { StickerIndex, unusedMs, type StickerRow } from './index-store.js';
import type { Recognition, StickerReview } from '../recognition.js';
import { keywords, candidateTags, reviewedTags } from './matching.js';
import { validInlineText } from '../../shared/inline-text.js';

function checkTags(tags:string) {
  if (containsCredentials(tags) || !validInlineText(tags) || !keywords(tags).length)
    throw new InputError('请填写可检索的情绪、场景或 Emoji 标签。');
}

type Review=(digest:string,valid:()=>boolean)=>Promise<StickerReview|undefined>;

export class StickerLibrary implements StickerProvider {
  private readonly files:StickerFiles;
  private readonly index:StickerIndex;
  private readonly pending=new Map<string,Promise<InspectedImage>>();
  private backfill?:Promise<void>;
  private decoding=Promise.resolve();
  private readonly jobs=new Map<string,Promise<void>>();
  private readonly writes=new Set<Promise<void>>();
  private readonly confirmations=new Map<string,string|symbol>();
  private readonly cancelled=new Set<string>();
  private readonly failedWithdrawals=new Map<string,Set<string>>();
  private readonly recent=new Map<string,string[]>();
  readonly stats={offered:0,selected:0,matched:0,delivered:0};
  private timer?:NodeJS.Timeout;
  private cleaning?:Promise<void>;
  private closed=false;
  private closing?:Promise<void>;
  private nextWarning=0;
  revision=0;

  constructor(root:string,private readonly changed:()=>void,private readonly warning:()=>void,
      private readonly now=Date.now) {
    this.files=new StickerFiles(join(root,'stickers'));
    this.index=new StickerIndex(join(root,'stickers.sqlite'));
  }

  private notify(scope:string) {
    this.confirmations.delete(scope);
    this.revision++;
    this.changed();
  }
  private warn() {
    const now=this.now();
    if (now<this.nextWarning) return;
    this.nextWarning=now+60_000;
    this.warning();
  }

  start() {
    if (this.closed || this.timer) return;
    const sweep=()=>{
      if (this.closed || this.cleaning) return;
      this.cleaning=this.prune().catch(()=>this.warn()).finally(()=>{this.cleaning=undefined;});
    };
    sweep();
    this.ensurePixels();
    this.timer=setInterval(sweep,3600000).unref();
  }

  async prune() {
    if (!this.closed) this.index.trimUsage(this.now());
    while (!this.closed) {
      const rows=this.index.expired(this.now());
      for (const row of rows) this.remove(row);
      if (rows.length<64) return;
      await yieldTurn();
    }
  }

  private track(work:Promise<void>) {
    this.writes.add(work);
    const done=()=>this.writes.delete(work);
    work.then(done,done);
    return work;
  }

  async idle() {
    while (this.writes.size || this.cleaning)
      await Promise.allSettled([...this.writes,this.cleaning]);
  }

  close() {
    if (this.closing) return this.closing;
    // Stop admission synchronously. Previously accepted writes and repeat
    // receipts may finish, but still observe withdrawal and permission checks.
    this.closed=true;
    clearInterval(this.timer);
    this.closing=this.idle().finally(()=>this.index.close());
    return this.closing;
  }

  private ensurePixels() {
    return this.backfill ??= this.track(this.indexExisting().catch(()=>this.warn()));
  }

  private async indexExisting() {
    let cursor:number|undefined=0;
    while (!this.closed && (cursor=this.index.reindex(cursor))!==undefined) await yieldTurn();
    if (this.closed) return;
    for (const {digest,format} of this.index.legacy()) {
      await yieldTurn();
      if (this.closed) return;
      try {
        const file=await this.files.read(digest,format);
        this.index.rememberExisting(await inspectSticker(file.data));
      } catch { this.warn(); }
    }
  }

  private inspect(bytes:Buffer) {
    const key=fingerprint(bytes);
    const current=this.pending.get(key);
    if (current) return current;
    // Limit peak memory to one multi-frame decode. A previously validated
    // byte hash can reuse its pixel fingerprint without decoding again.
    const job=this.decoding.then(async()=>{
      const known=this.index.known(key);
      if (known && !animatedPng(bytes)) {
        const format=imageType(bytes)?.slice('image/'.length);
        if (format==='jpeg' || format==='png' || format==='webp' || format==='gif')
          return {pixels:known.pixels,digest:key,format,data:bytes} as InspectedImage;
      }
      return inspectSticker(bytes,key);
    }).finally(()=>this.pending.delete(key));
    this.decoding=job.then(()=>{},()=>{});
    this.pending.set(key,job);
    return job;
  }

  // Auto-collected images never gain a global grant, even on a hash hit.
  learn(message:Message,bytes:Buffer,result:Recognition,allowed:()=>boolean,review:Review) {
    const {groupId,id,attachments}=message;
    if (this.closed || !isGroup(groupId) || message.isSelf || message.embedded?.length ||
        message.replyToId || message.unresolvedQuote || message.clipped || attachments.length!==1 ||
        attachments[0]?.quoted || attachments[0]?.path) return;
    // A cached caption or platform sticker flag is never an approval.
    if (typeof review!=='function' || !allowed() || !candidateTags(result)) return;
    const source=sourceKey(groupId,id);
    if (this.jobs.has(source) || this.jobs.size>=8) return;
    const valid=()=>!this.cancelled.has(source) && allowed();
    const job=this.save(hash(groupId),bytes,review,valid,source).catch(error=>{
      if (!(error instanceof InputError)) this.warn();
    })
      .finally(()=>{this.jobs.delete(source);this.cancelled.delete(source);});
    this.jobs.set(source,this.track(job));
  }

  private async save(scope:string,bytes:Buffer,decision:string|Review,allowed:()=>boolean,source?:string) {
    await this.ensurePixels();
    if (!allowed()) return;
    const image=await this.inspect(bytes);
    if (!allowed()) return;
    if (source) {
      const digest=this.index.activeDigest(scope,image.pixels,this.now());
      if (digest) {
        const observe=(install?:()=>void)=>{
          this.index.observeExisting(scope,image,this.now(),source,install);
          this.notify(scope);
        };
        // Preserve repair of a missing original without storing a second
        // encoding or renewing the last-use timestamp on mere sightings.
        if (digest===image.digest) await this.files.publish(image,allowed,observe);
        else observe();
        return;
      }
    }
    // Decode and enforce file limits before spending an original-image call.
    // Only explicit local uploads can supply their own tags directly.
    const animated=typeof decision!=='string' && (image.format==='gif' && (gifInfo(bytes)?.frames??0)>1 ||
      image.format==='webp' && !stillWebp(bytes));
    const tags=typeof decision==='string' ? decision : reviewedTags(await decision(image.digest,allowed),animated);
    if (!tags || !allowed()) return;
    await this.files.publish(image,allowed,install=>{
      this.index.register(scope,image,tags,this.now(),source,install);
      this.notify(scope);
    });
  }

  async upload(bytes:Buffer,tags:string,deadline=Infinity) {
    if (this.closed) throw new InputError('图库正在关闭。');
    checkTags(tags);
    const valid=()=>{
      if (Date.now()>=deadline) throw new InputError('导入超时，图片未写入图库。');
      return true;
    };
    valid();
    await this.track(this.save('global',bytes,tags,valid));
  }

  withdraw(group:string,id:string) {
    return this.withdrawSources(group,[sourceKey(group,id)]);
  }

  withdrawSources(group:string,sources:readonly string[]) {
    if (this.closed) return false;
    const pending=this.failedWithdrawals.get(group)??new Set<string>();
    for (const source of sources) {
      if (this.jobs.has(source)) this.cancelled.add(source);
      pending.add(source);
    }
    const scope=hash(group);
    try {
      const changed=this.index.withdrawSources(scope,[...pending],(digest,format)=>this.files.remove(digest,format));
      if (this.failedWithdrawals.delete(group) || changed) this.notify(scope);
      return true;
    } catch {
      // A pending retry must also invalidate choices awaiting delivery.
      this.failedWithdrawals.set(group,pending);
      this.warn();
      return false;
    }
  }

  private remove(row:Pick<StickerRow,'scope'|'digest'|'format'>) {
    this.index.remove(row,()=>this.files.remove(row.digest,row.format));
    this.notify(row.scope);
  }

  // Expose only opaque scope IDs, counts and a one-use confirmation token.
  // A second listing does not revoke a previous tab's unchanged selection.
  retained(hidden:(scope:string)=>boolean) {
    if (this.closed) return [];
    return this.index.groups().filter(row=>hidden(row.scope)).flatMap(row=>{
      const token=this.confirmations.get(row.scope) ?? randomUUID();
      if (typeof token!=='string') return [];
      this.confirmations.set(row.scope,token);
      return {...row,token};
    });
  }

  clearRetained(scope:string,token:string,allowed:()=>boolean) {
    return this.track(this.clearGroup(scope,token,allowed));
  }

  private async clearGroup(scope:string,token:string,allowed:()=>boolean) {
    const conflict=()=>new InputError('图库或读取权限已变化，请重新列出未开放群。');
    if (this.closed || scope==='global' || !token || this.confirmations.get(scope)!==token) throw conflict();
    // Keep a private generation during removal. Any new grant or permission
    // change invalidates the next batch, even if the group goes offline again.
    const generation=Symbol();
    this.confirmations.set(scope,generation);
    try {
      for (;;) {
        if (this.closed || !allowed() || this.confirmations.get(scope)!==generation) throw conflict();
        const rows=this.index.removalBatch(scope);
        for (const row of rows)
          this.index.remove(row,()=>this.files.remove(row.digest,row.format));
        if (rows.length) {this.revision++;this.changed();}
        if (rows.length<64) return;
        await yieldTurn();
      }
    } finally {
      if (this.confirmations.get(scope)===generation) this.confirmations.delete(scope);
    }
  }

  delete(scope:string,digest:string) {
    if (this.closed) throw new InputError('图库正在关闭。');
    const row=this.index.find(scope,digest);
    if (row) this.remove(row);
  }

  update(scope:string,digest:string,tags:string,favorite:boolean,enabled:boolean) {
    if (this.closed) throw new InputError('图库正在关闭。');
    // A legacy placeholder may still be disabled or starred before retagging.
    if (this.index.find(scope,digest)?.tags!==tags) checkTags(tags);
    this.index.update(scope,digest,tags,favorite,enabled,this.now());
    this.notify(scope);
  }

  list(scope:string,query='',offset=0) {
    const rows=this.index.list(scope,query,offset,this.now());
    return {items:rows.slice(0,24).map(row=>({
      ...row,needsTags:!keywords(row.tags).length || undefined,
      expires:row.scope==='global' || row.favorite || !row.enabled ? undefined :
        Math.max(row.lastUsed??0,row.retentionAt??row.created)+unusedMs,
    })),more:rows.length>24};
  }

  async preview(scope:string,digest:string) {
    const current=()=>{
      if (this.closed) return;
      const row=this.index.find(scope,digest);
      if (row && this.index.retained(row,this.now())) return row;
    };
    const row=current();
    if (!row) return;
    const image=await this.files.read(row.digest,row.format);
    if (current()) return {mime:'image/'+image.format,bytes:image.data};
  }

  private used(scope:string,row:StickerRow) {
    const at=this.now();
    const history=this.recent.get(scope) ?? [];
    this.recent.set(scope,[row.digest,...history].slice(0,3));
    this.index.used(row,at);
    this.notify(row.scope);
  }

  repeated(group:string,id:string,bytes?:Buffer,previous:readonly RepeatedImage[]=[]) {
    if (this.closed) return;
    const sources=[{id,digest:bytes && fingerprint(bytes)},...previous]
      .map(item=>({key:sourceKey(group,item.id),digest:item.digest}));
    const record=()=>{
      try {
        const scope=hash(group);
        const digests=new Set<string>();
        for (const source of sources) {
          const local=this.index.bySource(source.key);
          if (local?.scope===scope) digests.add(local.digest);
          if (source.digest) digests.add(this.index.known(source.digest)?.digest ?? source.digest);
        }
        // One successful delivery credits one live grant. Prefer this room,
        // then the shared library. Never inspect another room's grants.
        for (const owner of [scope,'global']) for (const digest of digests) {
          const row=this.index.find(owner,digest);
          if (row?.enabled && this.index.retained(row,this.now())) return this.used(scope,row);
        }
      } catch {this.warn();}
    };
    // A successful repeat can precede background image validation. Do not hold
    // up the chat queue or count unrelated photos as sticker activity.
    const pending=sources.map(s=>this.jobs.get(s.key)).filter(job=>job!==undefined);
    if (pending.length) this.track(Promise.allSettled(pending).then(record));
    else record();
  }

  record(event:keyof typeof this.stats) {
    this.stats[event]++;
    this.changed();
  }

  available(group:string) {
    if (this.closed || this.failedWithdrawals.has(group)) return false;
    try { return this.index.available(hash(group),this.now()); }
    catch {this.warn();return false;}
  }

  moods(group:string) {
    if (this.closed || this.failedWithdrawals.has(group)) return [];
    try {return this.index.moods(hash(group),this.now());}
    catch {this.warn();return [];}
  }

  async pick(group:string,mood:string,signal:AbortSignal,exclude?:ReadonlySet<string>):Promise<StickerChoice|undefined> {
    signal.throwIfAborted();
    if (!this.available(group)) return;
    const scope=hash(group);
    const history=this.recent.get(scope) ?? [];
    const candidates=this.index.matches(scope,mood,this.now()).filter(row=>!exclude?.has(row.digest)).map(row=>{
      const hot=1+Math.min(10,row.seen)*0.08;
      const weight=row.score*hot*(row.favorite ? 2 : 1)*(row.scope===scope ? 1.3 : 1);
      return {row,priority:(history.includes(row.digest) ? 0.1 : 1)*weight*(1+Math.random())};
    }).sort((a,b)=>b.priority-a.priority);
    for (const {row} of candidates.slice(0,4)) {
      const valid=()=>{
        if (!this.available(group)) return false;
        const current=this.index.find(row.scope,row.digest);
        return !!current?.enabled && current.created===row.created && current.tags===row.tags &&
          this.index.retained(current,this.now());
      };
      try {
        const data=await forDelivery(await this.files.read(row.digest,row.format));
        signal.throwIfAborted();
        if (!valid()) continue;
        let sent=false;
        return {
          data,digest:row.digest,description:row.tags,valid,
          delivered:()=>{
            if (sent || this.closed) return;
            sent=true;
            try {this.used(scope,row);} catch {this.warn();}
          },
        };
      } catch {signal.throwIfAborted();this.warn();}
    }
  }
}

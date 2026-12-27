import { currentAttachment, hasCurrentDocument, mediaType } from '../../shared/content.js';
import { randomBytes } from 'node:crypto';
import { BridgeError } from '../../shared/errors.js';
import { channelFor,type Message } from '../../shared/channel.js';
import { inputBytes,validDocument,type DocumentOption,type DocumentSegment,type DocumentSource } from '../../shared/documents.js';
import { boundedText } from '../gate-summary.js';
import { ContentRegistry } from '../content/registry.js';

type Loader=(source:DocumentSource,signal:AbortSignal)=>Promise<Buffer>;
type Entry={
  group:string;owner:string;sourceIds:string[];expires:number;option:DocumentOption;
  original?:DocumentSource;file?:DocumentSegment;
};
const hour=3600000;
const token=()=> 'd_'+randomBytes(12).toString('hex');

export function acceptsDocuments(m:Message) {
  return !m.isSelf && !m.clipped && !m.unresolvedQuote &&
    (!m.embedded?.length || m.embedded.every(row=>row.kind==='parallel') ||
      (!!m.replyToId && m.embedded.every(row=>row.kind==='quote')));
}

// Volatile and session-local. Incoming documents retain only the adapter's
// opaque download handle. Generated content never becomes a filesystem path.
export class SessionDocuments {
  private readonly entries=new Map<string,Entry>();
  private readonly grants=new WeakMap<Message,string[]>();
  private readonly deliveries=new WeakMap<DocumentSegment,Entry>();
  private readonly quoted=new WeakSet<Message>();
  private readonly withdrawn=new Map<string,{group:string;expires:number}>();
  private upload(group:string,owner:string,key:string) { return JSON.stringify([group,owner,key]); }
  private timer?:NodeJS.Timeout;
  constructor(private readonly load:Loader,private readonly now=Date.now,
      private readonly content=new ContentRegistry()) {}

  get canRead() { return !!this.content.get('document'); }

  accepts(m:Message) { return acceptsDocuments(m) || this.quoted.has(m); }

  private prune() {
    const now=this.now();
    for (const [key,item] of this.entries) if (item.expires<=now) this.entries.delete(key);
    for (const [key,item] of this.withdrawn) if (item.expires<=now) this.withdrawn.delete(key);
    if (!this.entries.size && !this.withdrawn.size) { clearInterval(this.timer);this.timer=undefined; }
  }

  private add(item:Entry) {
    this.prune();
    // Grant expiry is fixed. Never evict a live handle just because another user uploaded a file.
    if (item.file) {
      let bytes=item.file.data.length;
      for (const entry of this.entries.values()) bytes+=entry.file?.data.length ?? 0;
      if (bytes>8*1024*1024) throw new BridgeError('TOO_LARGE','Temporary document storage full.');
    }
    this.entries.set(item.option.id,item);
    this.timer??=setInterval(()=>this.prune(),60000).unref();
  }

  // Freeze the visible handles at arrival, so a delayed turn cannot select
  // a newer upload or a file belonging to another member.
  observe(m:Message,sources:readonly DocumentSource[]) {
    if (m.isSelf || m.clipped) return;
    const quoted=sources.some(source=>source.quoted) && m.embedded?.every(row=>row.kind==='quote')!==false;
    if ((!acceptsDocuments(m) && !quoted) || channelFor(m.groupId).scopeKind==='unknown') return;
    this.prune();
    let acceptedQuote=false;
    for (const source of sources.slice(0,4)) {
      const attachment=m.attachments.findIndex(a=>a.id===source.id && mediaType(a.kind)==='file' &&
        (currentAttachment(m,a) || !!source.quoted && !!a.quoted && a.path==='1'));
      if (attachment<0 || (source.size??0)>inputBytes) continue;
      if (source.uploadKey) {
        // The protocol can announce the very same upload twice in either order.
        // Bind both message aliases to the first fixed lease in this session.
        if (this.withdrawn.has(this.upload(m.groupId,m.userId,source.uploadKey))) continue;
        const same=Array.from(this.entries.values()).find(item=>item.group===m.groupId &&
          item.owner===m.userId && item.original?.uploadKey===source.uploadKey);
        if (same) {
          acceptedQuote ||= !!source.quoted;
          if (!same.sourceIds.includes(m.id)) same.sourceIds.push(m.id);
          continue;
        }
      }
      acceptedQuote ||= !!source.quoted;
      this.add({group:m.groupId,owner:m.userId,sourceIds:[m.id],original:{...source},
        option:{id:token(),format:source.format,attachment,size:source.size,generated:false},expires:this.now()+hour});
    }
    if (acceptedQuote) this.quoted.add(m);
    const visible=[...this.entries.values()].filter(e=>e.group===m.groupId && e.owner===m.userId &&
      (!m.replyToId || e.sourceIds.includes(m.replyToId) || e.sourceIds.includes(m.id)));
    this.grants.set(m,visible.slice(-8).map(e=>e.option.id));
  }

  options(m:Message,triggers:Message[]) {
    this.prune();
    const attached=triggers.some(t=>hasCurrentDocument(t) || this.quoted.has(t));
    if (triggers.at(-1)!==m || !this.grants.has(m) ||
        triggers.some(t=>t.groupId!==m.groupId || t.userId!==m.userId || !this.accepts(t))) return [];
    // Only carry forward files actually attached to these turns. A later
    // quote must not hide a new upload or grant an unrelated older one.
    if (attached) {
      const ids=triggers.flatMap(t=>(this.grants.get(t)??[]).filter(id=>{
        const e=this.entries.get(id);
        return e?.original && e.sourceIds.includes(t.id);
      }));
      this.grants.set(m,[...new Set(ids)].slice(-8));
    }
    return (this.grants.get(m)??[]).flatMap(id=>{
      const e=this.entries.get(id);
      if (!e || (!e.file && !this.canRead) || e.group!==m.groupId || e.owner!==m.userId) return [];
      const source=triggers.findIndex(input=>e.sourceIds.includes(input.id));
      if (attached && source<0) return [];
      return [{...e.option,...(source>=0 && {source})}];
    });
  }

  private entry(m:Message,id:string) {
    const e=this.entries.get(id);
    if (!e || !this.grants.get(m)?.includes(id) || e.group!==m.groupId || e.owner!==m.userId ||
        e.expires<=this.now()) throw new BridgeError('QQ_DENIED','Document unavailable.');
    return e;
  }

  check(m:Message,id:string) {this.entry(m,id);}

  async read(m:Message,id:string,query:string|undefined,signal:AbortSignal,page?:number) {
    const item=this.entry(m,id);
    signal.throwIfAborted();
    const extract=this.content.get('document');
    if (!extract) throw new BridgeError('DISABLED','Document resolver disabled.');
    const bytes=item.file?.data ?? await this.load(item.original!,signal);
    signal.throwIfAborted();
    this.check(m,id);
    const {text,truncated}=await extract(bytes,item.option.format,signal,page);
    signal.throwIfAborted();
    this.check(m,id);
    if (!text) return {status:'no_text',truncated};
    const hit=query ? text.toLowerCase().indexOf(query.toLowerCase()) : 0;
    if (hit<0) return {status:'not_found',truncated};
    let from=Math.max(0,hit-360);
    if (from && /[\udc00-\udfff]/.test(text[from]??'')) from--;
    const excerpt=boundedText(text.slice(from),6000);
    return {status:'ok',format:item.option.format,page,excerpt,truncated:truncated || from>0 || excerpt.length<text.length};
  }

  create(m:Message,triggers:Message[],file:DocumentSegment) {
    if (!validDocument(file)) throw new BridgeError('INVALID_MAIN_SCHEMA','Invalid document.');
    const id=token();
    const dot=file.name.lastIndexOf('.');
    this.add({group:m.groupId,owner:m.userId,sourceIds:triggers.map(t=>t.id),file,expires:this.now()+hour,
      option:{id,generated:true,format:file.name.slice(dot+1) as DocumentOption['format'],
        size:file.data.length,title:file.name.slice(0,dot)}});
    this.grants.set(m,[...this.grants.get(m)??[],id]);
    this.deliveries.set(file,this.entries.get(id)!);
    return id;
  }

  discard(m:Message,id:string) {
    if (this.grants.get(m)?.includes(id) && this.entries.get(id)?.file) this.entries.delete(id);
  }

  generated(m:Message,id:string) {
    const item=this.entry(m,id),file=item.file;
    if (!file) throw new BridgeError('QQ_DENIED','Cannot forward an upload.');
    const outgoing={...file,data:Buffer.from(file.data)};
    this.deliveries.set(outgoing,item);
    return outgoing;
  }

  confirm(segment:DocumentSegment,receipt:string) {
    const item=this.deliveries.get(segment);
    if (item && item.sourceIds.length<80) item.sourceIds.push(receipt);
    this.deliveries.delete(segment);
  }

  withdraw(group:string,id:string) {
    for (const [key,item] of this.entries) {
      if (item.group!==group || !item.sourceIds.includes(id)) continue;
      const upload=item.original?.uploadKey;
      if (upload) this.withdrawn.set(this.upload(group,item.owner,upload),{group,expires:item.expires});
      this.entries.delete(key);
    }
    this.prune();
  }

  clear(matches:(group:string)=>boolean) {
    for (const [key,item] of this.withdrawn) if (matches(item.group)) this.withdrawn.delete(key);
    for (const [key,item] of this.entries) if (matches(item.group)) this.entries.delete(key);
    this.prune();
  }
}

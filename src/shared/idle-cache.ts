// Uniform idle time per cache. The Map is ordered by last successful use.
// Restored entries must be inserted oldest first. Peeking never renews a lease.
export const hour = 3600000;
export class IdleCache<K,V> {
  private readonly entries = new Map<K,{value:V;lastUsed:number}>();
  private timer?:NodeJS.Timeout;
  private next=Infinity;

  constructor(private cacheTime:number,private readonly evict?:(key:K,value:V)=>void) {}

  get size() { this.prune(); return this.entries.size; }
  *values() {
    this.prune();
    for (const [key,entry] of this.entries) yield [key,entry.value] as const;
  }
  setTime(ms:number) {
    this.prune();
    this.cacheTime=ms;
    this.prune();
  }

  set(key:K,value:V,lastUsed=Date.now()) {
    this.entries.delete(key);
    this.entries.set(key,{value,lastUsed});
    this.schedule(lastUsed+this.cacheTime);
  }

  peek(key:K) {
    const entry=this.entries.get(key);
    if (!entry) return;
    if (entry.lastUsed+this.cacheTime<=Date.now()) {
      this.delete(key);
      return;
    }
    return entry.value;
  }

  get(key:K) {
    const value=this.peek(key);
    if (value!==undefined) this.set(key,value);
    return value;
  }

  delete(key:K) {
    const entry=this.entries.get(key);
    if (entry && this.entries.delete(key)) this.evict?.(key,entry.value);
  }

  clear() {
    clearTimeout(this.timer);
    this.next=Infinity;
    this.entries.clear();
  }

  private schedule(until:number) {
    if (this.next<=until) return;
    clearTimeout(this.timer);
    this.next=until;
    this.timer=setTimeout(()=>{
      this.next=Infinity;
      this.prune();
    },Math.max(1,Math.min(0x7fffffff,Math.ceil(until-Date.now())))).unref();
  }

  private prune() {
    const now=Date.now();
    for (const [key,entry] of this.entries) {
      const until=entry.lastUsed+this.cacheTime;
      if (until>now) return this.schedule(until);
      this.delete(key);
    }
  }
}

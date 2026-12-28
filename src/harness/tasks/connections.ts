import type { TaskLimits } from './limits.js';

// Opening and closing connections use the same capacity as active ones.
// An idle lease can be evicted, a live request can only be cancelled by its owner.
interface Lease {
  service:string;
  idle:boolean;
  evict:()=>void;
}
export class ConnectionBudget {
  private readonly leases=new Set<Lease>();
  private readonly waiting=new Set<()=>void>();
  constructor(private readonly limits:TaskLimits,private readonly changed:()=>void=()=>{}) {}
  get size(){return this.leases.size;}
  private wake() {
    for (const notify of this.waiting) notify();
  }
  private count(service:string) {
    let n=0;
    for (const lease of this.leases) if (lease.service===service) n++;
    return n;
  }
  private evict(service?:string) {
    for (const lease of this.leases) if (lease.idle && (!service || service===lease.service)) {
      lease.idle=false;
      lease.evict();
      return true;
    }
    return false;
  }
  resize() {
    // Release one at a time. Dropping a limit must not kill active jobs.
    const excess=[...this.leases].find(l=>l.idle && this.count(l.service)>this.limits.perService);
    if (excess) this.evict(excess.service);
    else if (this.size>this.limits.connections) this.evict();
    this.wake();
  }
  async acquire(service:string,signal:AbortSignal,evict:()=>void) {
    for (;;) {
      signal.throwIfAborted();
      const local=this.count(service)>=this.limits.perService;
      if (!local && this.size<this.limits.connections) break;
      this.evict(local?service:undefined);
      await new Promise<void>((resolve,reject)=>{
        const clean=()=>{this.waiting.delete(next);signal.removeEventListener('abort',cancel);};
        const cancel=()=>{clean();reject(signal.reason);};
        const next=()=>{clean();resolve();};
        this.waiting.add(next);
        signal.addEventListener('abort',cancel,{once:true});
        if (signal.aborted) cancel();
      });
    }
    const lease:Lease={service,evict,idle:false};
    this.leases.add(lease);
    this.changed();
    return {
      activate:()=>{lease.idle=false;},
      idle:()=>{
        if (!this.leases.delete(lease)) return;
        lease.idle=true;
        this.leases.add(lease);
        this.resize();
      },
      release:()=>{if (this.leases.delete(lease)) {this.resize();this.changed();}},
    };
  }
}

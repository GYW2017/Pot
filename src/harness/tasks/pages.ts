import { IdleCache } from '../../shared/idle-cache.js';
import { sourceKey } from '../../shared/storage.js';
import { taskPageSize, type TaskOwner, type Ticket } from './ledger.js';

type Page = { group:string; start:number; ids:string[] };

// A follow-up selects an item on the page the owner actually saw. Keep
// identifiers only. Every turn rechecks the live ledger and tool policy.
export class TaskPages {
  private readonly pages=new IdleCache<string,Page>(10*60_000);

  clear(matches:(group:string)=>boolean) {
    for (const [key,page] of this.pages.values()) if (matches(page.group)) this.pages.delete(key);
  }

  open(owner:TaskOwner,records:Ticket[]) {
    const group=owner.groupId;
    const key=sourceKey(group,owner.userId);
    const list=(start:number)=>({group,start,ids:records.slice(start,start+taskPageSize).map(r=>r.id)});
    const previous=this.pages.peek(key);
    const live=new Map(records.map(record=>[record.id,record]));
    const project=(page:Page)=>page.ids.flatMap((id,offset)=>{
      const record=live.get(id);
      if (!record) return [];
      const {tool,state,delivery,available,updated}=record;
      return [{index:page.start+offset,tool,state,delivery,available,updated}];
    });
    // An empty confirmed page is still a binding. Only a delivered list
    // response may replace its slots before expiry, including index zero.
    const current=previous ?? list(0);
    let pending:Page|undefined;
    return {
      visible:project(current),
      select:(index:number)=>{
        if (current===previous && this.pages.peek(key)!==current) return;
        const id=current.ids[index-current.start];
        return id ? live.get(id) : undefined;
      },
      list:(start:number)=>{
        pending=list(start);
        return project(pending);
      },
      confirm:()=>{
        if (pending) this.pages.set(key,pending);
      },
    };
  }
}

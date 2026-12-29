import { BridgeError } from '../../shared/errors.js';
import { validInlineText } from '../../shared/inline-text.js';
import { containsCredentials } from '../../shared/sensitive-text.js';
import { beijing } from '../timing.js';
import type { PreparedReply } from '../tools.js';
import { IdleCache } from '../../shared/idle-cache.js';
import { sourceKey } from '../../shared/storage.js';
import { taskPageSize, type TaskOwner, type Ticket } from './ledger.js';

type Page = { group:string; start:number; ids:string[] };

function status(ticket:Ticket) {
  if (ticket.available) return '可补领';
  if (ticket.delivery==='unconfirmed') return '发送未确认';
  if (ticket.delivery==='sending') return '发送中';
  switch (ticket.state) {
    case 'acknowledging': return '接单中';
    case 'queued': return '排队中';
    case 'running': return '执行中';
    case 'interrupted': return '已中断';
    case 'completed': return '已完成';
    default: return '状态待确认';
  }
}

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
    const current=previous ?? {group,start:0,ids:records.slice(0,taskPageSize).map(r=>r.id)};
    return {
      visible:project(current),
      select:(index:number)=>{
        if (current===previous && this.pages.peek(key)!==current) return;
        const id=current.ids[index-current.start];
        return id ? live.get(id) : undefined;
      },
      // Render and confirm the same immutable slice. Do not give an LLM
      // control over which numbers, ordering or item count the owner sees.
      list:(start:number,titles:Record<string,string>,authorized:()=>Ticket[]):PreparedReply=>{
        const shown=records.slice(start,start+taskPageSize);
        if (!shown.length) throw new BridgeError('INVALID_MAIN_SCHEMA','Empty task page.');
        const page={group,start,ids:shown.map(row=>row.id)};
        const lines=shown.map((row,i)=>{
          const title=Object.hasOwn(titles,row.tool) ? titles[row.tool] : undefined;
          const name=title && title!==row.tool && title.length<=32 && validInlineText(title) &&
            !containsCredentials(title) ? title : '后台任务';
          return [String(start+i+1)+'. '+name,status(row),beijing(row.updated).slice(5)].join(' · ');
        });
        const heading='你的后台任务（共 '+records.length+' 项，更新时间为北京时间）';
        return {
          segments:[{type:'text',text:[heading,...lines].join('\n')}],
          beforeDelivery:()=>{
            const liveIds=new Set(authorized().map(row=>row.id));
            if (page.ids.some(id=>!liveIds.has(id)))
              throw new BridgeError('QQ_DENIED','Task listing changed before delivery.');
          },
          delivered:()=>this.pages.set(key,page),
        };
      },
    };
  }
}

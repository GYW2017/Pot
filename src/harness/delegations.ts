import { TaskPages } from './tasks/pages.js';
import { fitTaskResult } from './tasks/result.js';
import { sourceKey } from '../shared/storage.js';
import type { JobStore,Ticket } from './tasks/ledger.js';
import { isModelUnavailable } from './models/failures.js';
import { BridgeError, ImageUploadRejected, MaterialUploadRejected } from '../shared/errors.js';
import { taskLimits,type TaskLimits } from './tasks/limits.js';
import type { Message, Segment, VoiceProvider } from './contracts.js';
import { currentTurnId } from './turn.js';
import { Scheduler, type Outcome, type Task } from './scheduler.js';
import type { WebProgress } from './web.js';
import type { PreparedReply,ToolOutcome } from './tools.js';
import type { LookupUpdates } from './chat/lookup-updates.js';

function recheck(allowed:()=>boolean,signal:AbortSignal) {
  return ()=>{
    signal.throwIfAborted();
    if (!allowed()) throw new BridgeError('QQ_DENIED','Task revoked.');
  };
}
function failureMessage(name:string,error:unknown) {
  if (error instanceof BridgeError) {
    if (error.code==='TASK_TOOL_ERROR') return '工具返回了错误，没能取得可核实的结果。请核对一下请求条件。';
    if (error.code==='TASK_PROVIDER') return '这次工具调用的结果无法确认，已停止后续调用。';
  }
  return isModelUnavailable(error) ? '模型暂时不可用，这次没能完成，稍后再试吧'
    : '刚才的'+name+'没能完成，稍后再试吧。';
}

const speech = Symbol('speech');
const maxSpeechJobs = 3;
const stages = {
  planning:'任务分析',discovering:'加载任务工具',external:'调用外部工具',
  voice:'合成语音',acknowledging:'正在发回执',queued:'排队中',image:'核对原图',memory:'查找聊天记忆',
  search:'搜索来源',fetch:'读取网页',summary:'总结网页',asset:'处理附件',
  personality:'更新人设',writing:'整理回复',sending:'发送结果',
};
type Stage = keyof typeof stages;
export type Progress = (stage:Stage, web?:WebProgress)=>void;
type Job = {
  turnId?:string;
  groupId:string;userId:string;name:string;stage:Stage;external?:boolean;web?:WebProgress;
  started:number;updated:number;steps?:number;ticket?:string;workId?:string;cancelled?:boolean;
  lookup?:{updates:LookupUpdates;source:string;id?:string;cancelled:boolean;allowed:()=>boolean};
};
interface Assignment {
  dependencies?:ReadonlySet<string>;
  agentKey?:string;
  updates?:LookupUpdates;
  message:Message;
  sourceIds:string[];
  name:string;
  acknowledgement:string;
  allowed:()=>boolean;
  send:(segments:Segment[],signal:AbortSignal,sequence?:1|2,replyToId?:string,beforeDelivery?:()=>void,commit?:()=>void)=>Promise<void>;
  run:(signal:AbortSignal,progress:Progress,execution?:import('./tasks/api.js').TaskExecution)=>Promise<Segment[] | PreparedReply>;
  settled?:()=>void;
}

const text=(value:string):Segment[]=>[{type:'text',text:value}];

// Admission only holds the foreground until the acknowledgement is confirmed.
// The scheduler owns cancellation from then on, including jobs still queued.
export class Delegations {
  readonly scheduler:Scheduler;
  readonly pages=new TaskPages();
  private readonly jobs=new Set<Job>();
  private readonly latest=new Map<string,string>();
  constructor(notify?:(task:Task)=>void,private readonly changed:()=>void=()=>{},
      readonly agents?:import('./tasks/agent.js').TaskAgents,readonly ledger?:JobStore,
      private readonly limits:TaskLimits=taskLimits.parse({})) {
    this.scheduler=new Scheduler(task=>notify?.({...task,id:'background-'+task.id}),limits.parallel,limits.external);
  }

  get accepted(){return this.jobs.size;}

  private full(group:string,external:boolean) {
    const jobs=[...this.jobs];
    if (jobs.length>=this.limits.maxJobs || jobs.filter(j=>j.groupId===group).length>=this.limits.maxPerGroup) return true;
    return !this.scheduler.canAdmit(group,external,this.limits.maxWaiting,
      jobs.filter(job=>job.stage==='acknowledging'));
  }

  snapshot(label:(groupId:string)=>string) {
    return Array.from(this.jobs,job=>({
      turnId:job.turnId,group:label(job.groupId),ticket:job.ticket,cancellable:!!job.ticket && job.stage!=='sending' && !job.cancelled,name:job.name,stage:stages[job.stage],web:job.web,
      started:job.started,updated:job.updated,...(job.steps && {steps:job.steps}),
    }));
  }

  current({groupId,userId}:Message) {
    return [...this.jobs].filter(job=>job.groupId===groupId && job.userId===userId)
      .map(job=>job.name+' · '+stages[job.stage]+(job.web?' · 已读 '+job.web.pages+' 页':''));
  }

  control(last:Message,row:Ticket|undefined,action:'cancel'|'result',active:()=>boolean):ToolOutcome {
    const ledger=this.ledger;
    const allowed=()=>active() && !!row && (!row.tool.startsWith('task.') ||
      this.agents?.allowed(last.groupId,row.tool.slice(5)));
    const reply=(value:string)=>({kind:'deliver' as const,segments:text(value)});
    if (!row || !ledger || !allowed()) throw new BridgeError('QQ_DENIED','Task revoked.');
    if (action==='cancel') return reply(this.cancel(last,row.id)
      ? '已停止等待这项任务，正在外部执行的操作可能仍会完成。':'这项任务当前无法取消。');
    const value=ledger.read(last,row.id);
    if (!value) return reply('这项任务没有可补领的文字结果。');
    return {...reply(value),beforeDelivery:()=>{
      if (!allowed() || ledger.read(last,row.id)!==value) throw new BridgeError('QQ_DENIED','Task revoked.');
    },delivered:()=>ledger.claimed(last,row.id)};
  }

  cancel(requester:Message,ticket:string) {
    const job=[...this.jobs].find(item=>item.ticket===ticket && item.groupId===requester.groupId &&
      item.userId===requester.userId && item.stage!=='sending');
    return !!job && this.stop(job);
  }

  cancelFromConsole(ticket:string) {
    const job=[...this.jobs].find(j=>j.ticket===ticket);
    return !!job && this.stop(job);
  }

  private stop(job:Job) {
    if (job.cancelled || job.stage==='sending') return false;
    job.cancelled=true;
    if (job.workId) this.scheduler.cancel(job.workId);
    this.changed();
    return true;
  }

  interrupt(group:string) { this.latest.delete(group); }

  observe(message:Message): false | {turnId?:string;action:'merged'|'cancel'} {
    const {groupId,userId,id}=message;
    const previous=this.latest.get(groupId);
    this.latest.set(groupId,id);
    if (!previous) return false;
    const candidates=[...this.jobs].filter(j=>j.groupId===groupId && j.userId===userId && j.lookup);
    if (candidates.length!==1) return false;
    const job=candidates[0]!, lookup=job.lookup!;
    if (job.stage==='sending' || lookup.cancelled || !lookup.allowed() ||
        previous!==(lookup.updates.ids.at(-1) ?? lookup.source)) return false;
    const action=lookup.updates.accept(message,Date.now()-job.started);
    if (action==='merged' || (action==='cancel' && this.cancelLookup(lookup)))
      return {turnId:job.turnId,action};
    return false;
  }

  private cancelLookup(lookup:NonNullable<Job['lookup']>) {
    lookup.cancelled=true;
    return lookup.id===undefined || this.scheduler.cancel(lookup.id);
  }

  withdraw(group:string,id:string) {
    for (const job of this.jobs) if (job.groupId===group && job.lookup?.updates.ids.includes(id))
      this.cancelLookup(job.lookup);
  }

  // Speech is the reply itself. It uses the supervised background queue
  // without a separate acknowledgment or another generation by Main.
  async speak(task:Pick<Assignment,'message'|'allowed'|'send'|'sourceIds'>, voice:VoiceProvider,
      transcript:string, signal:AbortSignal, fallback?:(group:string,reason:string)=>void):Promise<Outcome> {
    signal.throwIfAborted();
    if (!task.allowed()) return 'skipped';
    const {groupId,userId}=task.message;
    const tooLong = [...transcript].length > 120;
    if (tooLong || this.jobs.size>=this.limits.maxJobs ||
        [...this.jobs].filter(job=>job.groupId===groupId).length>=this.limits.maxPerGroup || [...this.jobs].filter(j=>j.name==='语音回复').length>=maxSpeechJobs) {
      fallback?.(groupId, tooLong ? '语音过长' : '后台繁忙');
      await task.send(text(transcript),signal,undefined,undefined,recheck(task.allowed,signal));
      return 'replied';
    }
    const job:Job={turnId:currentTurnId(),groupId,userId,name:'语音回复',stage:'queued',started:Date.now(),updated:Date.now()};
    this.jobs.add(job);
    this.changed();
    const work=this.scheduler.schedule('direct',groupId,task.sourceIds,async abort=>{
      const valid=()=>task.allowed() && !abort.aborted;
      if (!valid()) return 'skipped';
      job.stage='voice'; job.updated=Date.now(); this.changed();
      let segments:Segment[];
      try {
        const data=await voice.synthesize(transcript,abort);
        segments=[{type:'voice',data,transcript}];
      } catch {
        if (!valid()) return 'skipped';
        fallback?.(groupId,'本机合成失败');
        segments=text(transcript);
      }
      if (!valid()) return 'skipped';
      job.stage='sending'; job.updated=Date.now(); this.changed();
      await task.send(segments,abort,undefined,undefined,recheck(task.allowed,abort));
      return 'replied';
    }, {resource:speech,turnId:job.turnId});
    void work.done.then(()=>{this.jobs.delete(job);this.changed();});
    return 'deferred';
  }

  async submit(task:Assignment,signal:AbortSignal):Promise<Outcome> {
    const {groupId,userId}=task.message;
    signal.throwIfAborted();
    if(!task.allowed())return 'skipped';
    const external=!!task.agentKey?.startsWith('task.');
    if (this.full(groupId,external)) {
      await task.send(text('手上的任务还没做完，这次没接下，稍后再试吧。'),signal);
      return 'replied';
    }
    let ticket:string|undefined;
    if (task.agentKey && this.ledger) {
      try {
        ticket=this.ledger.begin(task.message,task.agentKey,task.sourceIds);
        if (task.dependencies) this.ledger.link(ticket,[...task.dependencies]);
      }
      catch {
        await task.send(text('后台任务暂时无法登记，这次没有开始执行。'),signal);
        return 'replied';
      }
    }
    const job:Job={turnId:currentTurnId(),groupId,userId,ticket,external,name:task.name,stage:'acknowledging',started:Date.now(),updated:Date.now()};
    // Register the source before the receipt leaves. A cancellation while
    // sending prevents admission without replaying or aborting the receipt.
    if (task.updates) job.lookup={updates:task.updates,source:task.message.id,cancelled:false,allowed:task.allowed};
    this.jobs.add(job);
    this.changed();
    const progress:Progress=(stage,web)=>{
      if (stage==='writing' || stage==='sending') task.updates?.freeze();
      if (stage==='planning') job.steps=(job.steps??0)+1;
      job.stage=stage;
      if(web)job.web=web;
      job.updated=Date.now();
      this.changed();
    };
    const remove=()=>{this.jobs.delete(job);this.changed();};
    let scheduled=false;
    try {
      await task.send(text(task.acknowledgement),signal,1,undefined,recheck(task.allowed,signal));
      signal.throwIfAborted();
      if(job.cancelled || job.lookup?.cancelled || !task.allowed())return 'replied';
      if (ticket) this.ledger!.mark(ticket,'queued');
      progress('queued');
      const work=this.scheduler.schedule('direct',groupId,task.sourceIds,async abort=>{
        if(job.cancelled || job.lookup?.cancelled || !task.allowed())return 'skipped';
        if (ticket) this.ledger!.mark(ticket,'running');
        // Only preparation failures are safe to acknowledge. An adapter
        // failure below may mean the message already reached the chat.
        const permitted=recheck(task.allowed,abort);
        const guard=(check?:()=>void)=>()=>{
          permitted();
          if (ticket && !this.ledger!.present(ticket)) throw new BridgeError('QQ_DENIED','Task sources withdrawn.');
          check?.();
        };
        const preparationFailed=async(error:unknown,check?:()=>void):Promise<never>=>{
          const denied=error instanceof BridgeError && ['QQ_DENIED','TOOL_POLICY_CHANGED','OUTBOUND_BLOCKED'].includes(error.code);
          if(!denied && !abort.aborted && task.allowed()){
            check?.();
            progress('sending');
            await task.send(text(failureMessage(task.name,error)),abort,2,undefined,guard(check));
          }
          throw error;
        };
        let result:Segment[] | PreparedReply;
        try {
          const run=(signal:AbortSignal,execution?:import('./tasks/api.js').TaskExecution)=>task.run(signal,progress,execution);
          result=task.agentKey && this.agents
            ? await this.agents.run(task.agentKey,task.message,abort,run,{
                ticket,dependencies:task.dependencies,allowed:task.allowed,
                inherit:parent=>{if(ticket)this.ledger!.inherit(ticket,parent);},
              })
            : await run(abort);
        } catch(error) {
          return preparationFailed(error);
        }
        abort.throwIfAborted();
        if(!task.allowed())return 'skipped';
        // Never attempt a second delivery if the first send was ambiguous.
        progress('sending');
        const reply:PreparedReply=Array.isArray(result) ? {segments:result} : {...result};
        const only=reply.segments[0];
        if (task.agentKey?.startsWith('task.') && reply.segments.length===1 && only?.type==='text')
          reply.segments=[{...only,text:fitTaskResult(only.text)}];
        let prepared=false;
        const commit=(segments:Segment[])=>{
          if (!ticket || prepared) return;
          const first=segments[0];
          // Only an approved text result of an external task may be reclaimed.
          // Never persist chat evidence, generated media or tool arguments.
          const text=task.agentKey?.startsWith('task.') && segments.length===1 && first?.type==='text'
            ? first.text : undefined;
          this.ledger!.link(ticket,[...(task.dependencies??[]),...(task.updates?.ids??[]).map(id=>sourceKey(groupId,id))]);
          if (!this.ledger!.beforeSend(ticket,text)) throw new BridgeError('QQ_DENIED','Task revoked.');
          prepared=true;
        };
        try {
          await task.send(reply.segments,abort,2,undefined,guard(reply.beforeDelivery),()=>commit(reply.segments));
        } catch (error) {
          const fallback=reply.fallback;
          const rejectedSticker=(error instanceof ImageUploadRejected || error instanceof MaterialUploadRejected) && reply.segments.some(s=>s.type==='image' && s.sticker);
          if (!fallback || (error!==fallback.reason && !rejectedSticker)) throw error;
          // No message was posted. Recheck permissions
          // before preparing text and again after its own outbound review.
          fallback.check();
          let replacement:Segment[];
          try {
            replacement=await fallback.prepare(abort,progress);
          } catch (failure) {
            return preparationFailed(failure,fallback.check);
          }
          progress('sending');
          await task.send(replacement,abort,2,undefined,guard(fallback.check),()=>commit(replacement));
          return 'replied';
        }
        reply.delivered?.();
        return 'replied';
      },{external,turnId:job.turnId});
      scheduled=true;
      job.workId=work.id;
      if (job.lookup) job.lookup.id=work.id;
      void work.done.then(result=>{
        if (ticket) {
          if (result.outcome==='replied') this.ledger!.mark(ticket,'sent');
          else {
            this.ledger!.mark(ticket,'unconfirmed');
            this.ledger!.mark(ticket,result.state==='failed'?'failed':'cancelled');
          }
        }
        if (result.outcome!=='replied') this.agents?.revoke(groupId,new Set(task.sourceIds.map(id=>sourceKey(groupId,id))));
        remove();task.settled?.();
      });
      return 'replied';
    } finally {
      if(!scheduled){if (ticket)this.ledger!.mark(ticket,job.cancelled?'cancelled':'failed');remove();}
    }
  }
}

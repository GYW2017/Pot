import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { BridgeError } from '../../shared/errors.js';
import { sourceKey } from '../../shared/storage.js';
import { untilAborted } from '../../shared/abort.js';
import type { Message } from '../contracts.js';
import type { Progress } from '../delegations.js';
import { permitted,type ToolPolicy } from '../tool-policy.js';
import { taskKey,type TaskConnection,type TaskType } from './api.js';
import { toolLoop,type Mission,type TaskModel } from './tool-loop.js';

const current=new AsyncLocalStorage<TaskAgent>();
const revoked=()=>new BridgeError('TOOL_POLICY_CHANGED','Task authorization changed.');

// Keep the existing session families for built-ins. A tool opted out of
// reuse gets a new cache namespace per job, including its final write-up.
export function taskSession(role:string,original?:string) {
  return current.getStore()?.session(role,original)??original;
}

export class TaskAgent {
  private connection?:TaskConnection;
  private readonly sessions=new Map<string,string>();
  private readonly controller=new AbortController();
  private previous?:string;
  private readonly sources=new Set<string>();
  private idle?:NodeJS.Timeout;
  private busy=false;
  get running() {return this.busy;}
  constructor(readonly group:string,readonly key:string,readonly reuse:boolean,
      readonly type?:TaskType) {}

  session(role:string,original?:string) {
    if (this.reuse && !this.type && original) return original;
    const key=role+'/'+(original??'');
    if (!this.sessions.has(key)) this.sessions.set(key,randomUUID());
    return this.sessions.get(key)!;
  }

  get dependencies() {return [...this.sources];}

  dependsOn(keys:ReadonlySet<string>) {
    return [...keys].some(key=>this.sources.has(key));
  }

  async close() {
    clearTimeout(this.idle);
    if (this.busy) this.controller.abort(revoked());
    const connection=this.connection;
    this.connection=undefined;
    this.previous=undefined;
    this.sources.clear();
    await connection?.close().catch(()=>{});
  }

  async execute<T>(parent:AbortSignal,run:(signal:AbortSignal)=>Promise<T>,release:()=>void) {
    if (this.busy) throw new BridgeError('BUSY','Task already running.');
    this.busy=true;
    clearTimeout(this.idle);
    const signals=[parent,this.controller.signal];
    if (this.type) signals.push(AbortSignal.timeout(this.type.timeoutMs));
    const signal=AbortSignal.any(signals);
    try {
      signal.throwIfAborted();
      const result=await current.run(this,()=>this.type ? untilAborted(signal,()=>run(signal)) : run(signal));
      signal.throwIfAborted();
      return result;
    } finally {
      this.busy=false;
      if (!this.controller.signal.aborted && this.reuse) {
        this.idle=setTimeout(release,(this.type?.idleMinutes??15)*60000).unref();
      }
    }
  }

  async external(model:TaskModel,mission:Mission,ids:readonly string[],signal:AbortSignal,
      check:()=>void,progress:Progress) {
    const type=this.type;
    if (!type || type.id!==mission.type) throw revoked();
    for (const id of ids) this.sources.add(sourceKey(this.group,id));
    check();
    progress('discovering');
    if (!this.connection || this.connection.closed) {
      const connection=await type.source.open(signal);
      if (signal.aborted) {await connection.close();signal.throwIfAborted();}
      this.connection=connection;
    }
    check();
    const tools=await this.connection.discover(signal);
    check();
    const summary=await toolLoop(model,this.session('task')!,mission,this.previous,tools,
      type.maxSteps,signal,check,progress);
    check();
    if (this.reuse) this.previous=summary;
    return summary;
  }
}

// Hosts retain an instance only within its room, requester, capability,
// model route and policy. Each execution gets an independent abort signal.
export class TaskAgents {
  private readonly agents=new Map<string,TaskAgent>();
  private readonly closing=new Set<Promise<void>>();
  constructor(private readonly policy:ToolPolicy,private readonly model:TaskModel,
      readonly types:readonly TaskType[],private readonly defaults:Record<string,boolean>) {}

  available(group:string) {
    if (!this.types.length || !this.model.roleReady('task')) return [];
    return this.types.filter(t=>this.allowed(group,t.id)).map(({id,description})=>({id,description}));
  }

  allowed(group:string,id:string) {
    const {mainModelKey,taskModelKey}=this.model;
    return this.types.some(t=>t.id===id) && [mainModelKey,taskModelKey].every(model=>permitted(this.policy,group,'delegate_task',model) &&
      permitted(this.policy,group,taskKey(id),model));
  }

  private release(id:string,agent:TaskAgent) {
    if (this.agents.get(id)!==agent) return;
    this.agents.delete(id);
    const done=agent.close();
    this.closing.add(done);
    void done.finally(()=>this.closing.delete(done));
  }

  run<T>(key:string,message:Pick<Message,'groupId'|'userId'>,signal:AbortSignal,work:(signal:AbortSignal)=>Promise<T>,
      link?:(keys:readonly string[])=>void) {
    const type=this.types.find(t=>taskKey(t.id)===key);
    if (!type && !Object.hasOwn(this.defaults,key)) return work(signal);
    const {groupId,userId}=message;
    const reuse=this.policy.reuse?.[key]??type?.reuse??this.defaults[key]??false;
    const id=JSON.stringify([groupId,userId,key,this.model.mainModelKey,this.model.taskModelKey,this.policy.providers[key]]);
    const prior=this.agents.get(id);
    if (prior && !reuse && !prior.running) this.release(id,prior);
    // A nested tool must never tear down an occupied agent or enqueue
    // behind its own worker. Use an independent execution in that case.
    const cached=reuse && !prior?.running;
    const agent=(cached && prior) || new TaskAgent(groupId,key,cached,type);
    const handle=cached?id:randomUUID();
    this.agents.set(handle,agent);
    const release=()=>this.release(handle,agent);
    return agent.execute(signal,abort=>{
      link?.(agent.dependencies);
      return work(abort);
    },release).then(value=>{
      if (!cached) release();
      return value;
    },error=>{release();throw error;});
  }

  prepare(message:Message,type:string) {
    const {groupId}=message;
    const route=this.model.taskModelKey;
    const main=this.model.mainModelKey;
    const valid=()=>this.allowed(groupId,type) && this.model.mainModelKey===main &&
      this.model.taskModelKey===route && this.model.roleReady('task');
    if (!valid()) throw revoked();
    return {
      valid,
      perform:async (mission:Mission,ids:readonly string[],signal:AbortSignal,progress:Progress,allowed:()=>boolean)=>{
        const agent=current.getStore();
        const check=()=>{
          signal.throwIfAborted();
          if (!valid() || !allowed()) throw revoked();
        };
        if (!agent || agent.group!==groupId || agent.key!==taskKey(type)) throw revoked();
        return agent.external(this.model,mission,ids,signal,check,progress);
      },
    };
  }

  revoke(group:string,keys:ReadonlySet<string>) {
    for (const [id,agent] of this.agents)
      if (agent.group===group && agent.dependsOn(keys)) this.release(id,agent);
  }
  refresh() {
    for (const [id,agent] of this.agents) {
      const allowed=agent.type ? this.allowed(agent.group,agent.type.id)
        : permitted(this.policy,agent.group,agent.key,this.model.mainModelKey);
      const reuse=this.policy.reuse?.[agent.key]??agent.type?.reuse??this.defaults[agent.key]??false;
      if (!allowed || (!agent.running && agent.reuse && !reuse)) this.release(id,agent);
    }
  }

  clear(matches:(group:string)=>boolean,preserve?:string) {
    for (const [id,agent] of this.agents) if (agent.key!==preserve && matches(agent.group)) this.release(id,agent);
  }
  async closed() { await Promise.allSettled(this.closing); }
}

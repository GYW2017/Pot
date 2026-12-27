import { BridgeError } from '../../shared/errors.js';
import { z } from 'zod';
import { actionSource,userText } from '../../shared/content.js';
import { containsCredentials,maskMentions } from '../../shared/sensitive-text.js';
import { taskKey } from '../tasks/api.js';
import { chat,type MainToolRegistry } from './host.js';

const goal=z.string().trim().min(1).max(1200).refine(s=>!containsCredentials(s));
const request=z.strictObject({
  type:z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/),goal,
  acknowledgement:z.string().trim().min(1).max(160).refine(s=>!containsCredentials(s)).optional(),
});

// Main can choose a type and describe the intended result, never a server,
// individual tool, account or delivery target. Recover the original locally.
export function registerTask(tools:MainToolRegistry) {
  tools.register({
    name:'delegate_task',title:'后台任务',schema:request,
    description:'需要 taskTypes 列出的专长时委派后台助手。type 只填目录中的 id，goal 保留原始需求、约束和交付格式。'+
      '宿主会附上本轮提问原文。不要提供身份、凭据、群聊记录或臆造工具名。acknowledgement 简述接下的任务。',
    isAvailable:turn=>!!turn.taskTypes?.length && turn.triggers.every(m=>actionSource(m) &&
      m.userId===turn.triggers[0]?.userId && !containsCredentials(userText(m))) &&
      turn.triggers.reduce((n,m)=>n+userText(m).length,0)<=4096,
    validate:({type},turn)=>!!turn.taskTypes?.some(t=>t.id===type),
    execute:({type,goal,acknowledgement},ctx)=>{
      const host=chat(ctx.host);
      const task=host.agents.prepare(host.turn.last,type);
      const view=host.view();
      const original=ctx.triggers.map(m=>maskMentions(userText(m))).join('\n');
      const ids=ctx.triggers.map(m=>m.id);
      return {
        kind:'defer',name:'后台任务 · '+type,agentKey:taskKey(type),valid:task.valid,
        acknowledgement:acknowledgement??'我去处理一下，整理好了回你。',
        run:async(signal,progress)=>{
          const summary=await task.perform({type,goal,original},ids,signal,progress,host.active);
          progress('writing');
          return host.answer(view,'delegate_task',{type,summary},signal);
        },
      };
    },
  });
  tools.register({
    name:'task_control',title:'管理后台任务',
    description:'用户主动要求取消本人在本会话的后台任务，或补领发送未确认的结果时调用。'+
      '从 taskRecords 选 index。仅查询进度时直接根据记录作答，未确认不代表一定未收到。不要说出内部编号。',
    schema:z.strictObject({action:z.enum(['cancel','result']),index:z.int().min(0).max(7)}),
    isAvailable:t=>!!t.taskRecords?.length && t.triggers.every(m=>actionSource(m) && m.userId===t.triggers[0]?.userId),
    validate:({index},t)=>!!t.taskRecords?.[index],
    execute:({action,index},ctx)=>{
      const host=chat(ctx.host);
      const {last}=host.turn;
      const row=host.records[index]!;
      const reply=(text:string)=>({kind:'deliver' as const,segments:[{type:'text' as const,text}]});
      const ledger=host.jobs.ledger;
      const allowed=()=>host.active() && (!row.tool.startsWith('task.') ||
        host.agents.allowed(last.groupId,row.tool.slice(5)));
      if (!ledger || !allowed()) throw new BridgeError('QQ_DENIED','Task revoked.');
      if (action==='cancel') return reply(host.jobs.cancel(last,row.id) ?
        '已停止等待这项任务，正在外部执行的操作可能仍会完成。':'这项任务当前无法取消。');
      const text=ledger.read(last,row.id);
      if (!text) return reply('这项任务没有可补领的文字结果。');
      return {...reply(text),beforeDelivery:()=>{
        if (!allowed() || ledger.read(last,row.id)!==text) throw new BridgeError('QQ_DENIED','Task revoked.');
      },delivered:()=>ledger.claimed(last,row.id)};
    },
  });
}

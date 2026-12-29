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
    name:'delegate_task',fields:['taskTypes'],title:'后台任务',schema:request,
    description:'需要 taskTypes 列出的专长时委派后台助手。type 只填目录中的 id，goal 保留原始需求、约束和交付格式。'+
      '宿主会附上本轮提问原文。不要提供身份、凭据、群聊记录或臆造工具名。acknowledgement 简述接下的任务。',
    isAvailable:turn=>!!turn.taskTypes?.length && turn.triggers.every(m=>actionSource(m) &&
      m.userId===turn.triggers[0]?.userId && !containsCredentials(userText(m))) &&
      turn.triggers.reduce((n,m)=>n+userText(m).length,0)<=4096,
    validate:({type},turn)=>!!turn.taskTypes?.some(t=>t.id===type),
    execute:({type,goal,acknowledgement},ctx)=>{
      const host=chat(ctx.host);
      const task=host.prepareTask(type);
      const view=host.view();
      const original=ctx.triggers.map(m=>maskMentions(userText(m))).join('\n');
      const ids=ctx.triggers.map(m=>m.id);
      return {
        kind:'defer',name:'后台任务 · '+type,agentKey:taskKey(type),valid:task.valid,
        acknowledgement:acknowledgement??'我去处理一下，整理好了回你。',
        run:async(signal,progress,execution)=>{
          if (!execution?.perform) throw new BridgeError('TASK_PROVIDER','Missing task implementation.');
          const summary=await execution.perform({type,goal,original},ids,signal,progress,host.active);
          progress('writing');
          return host.answer(view,'delegate_task',{type,summary},signal);
        },
      };
    },
  });
  tools.register({
    name:'task_control',fields:['taskRecords','taskRecordCount'],title:'管理后台任务',
    description:'用户主动要求取消本人在本会话的后台任务，或补领发送未确认的结果时调用。'+
      '从 taskRecords 选 index，未确认的可补领结果优先。若有 taskRecordCount，list 可从指定零基 index 查看后续记录。list 传 0 刷新首页。当前页为空时旧序号已失效，先刷新并请用户重新选择。取消和补领只能使用当前页展示的 index。不要说出内部编号。',
    schema:z.strictObject({action:z.enum(['cancel','result','list']),index:z.int().nonnegative()}),
    isAvailable:t=>!!(t.taskRecords?.length || t.taskRecordCount) && t.triggers.every(m=>actionSource(m) && m.userId===t.triggers[0]?.userId),
    validate:({index,action},t)=>action==='list' ? index<(t.taskRecordCount??t.taskRecords?.length??0)
      : t.taskRecords?.length===0 || !!t.taskRecords?.some(record=>record.index===index),
    execute:({action,index},ctx)=>{
      const host=chat(ctx.host);
      // A stale model selection can only produce a notice, never a ledger read.
      if (action!=='list' && host.turn.context.taskRecords?.length===0)
        return {kind:'deliver',segments:[{type:'text',text:'刚才那页任务已失效，请重新查看列表再选择。'}]};
      return host.controlTask(index,action);
    },
  });
}

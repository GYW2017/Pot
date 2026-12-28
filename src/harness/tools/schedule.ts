import { actionSource } from '../../shared/content.js';
import { z } from 'zod';
import { BridgeError } from '../../shared/errors.js';
import { scheduleDescriptions, scheduleCreateHint, scheduleListHint, scheduleTool } from '../timing.js';
import { chat, handled, type MainToolRegistry } from './host.js';

const titles = {
  create:'创建定时任务',
  list:'查询定时任务',
  update:'修改定时任务',
  cancel:'取消定时任务',
  result:'查询执行结果',
};

export function registerSchedule(tools:MainToolRegistry) {
  for (const schema of scheduleTool.options) {
    const action=schema.shape.action.value;
    const {action:_,...fields}=schema.shape;
    const initial=action==='create' || action==='list';
    tools.register({
      name:'schedule_'+action, title:titles[action],
      ...(action==='create' && {agent:{reuse:false}}),
      description:action==='create' ? scheduleCreateHint : action==='list' ? scheduleListHint : scheduleDescriptions[action],
      schema:z.strictObject(fields), phases:initial ? ['initial'] : ['schedule'],
      isAvailable:turn=>!!turn.scheduleEnabled && (initial || turn.scheduleFeedback?.purpose===action),
      validate:(args,turn)=>{
        const sender=turn.triggers[args.source];
        return actionSource(sender) && sender.userId===turn.triggers.at(-1)?.userId &&
          scheduleTool.safeParse({...args,action}).success;
      },
      execute:async (args,ctx)=>{
        const tool=scheduleTool.parse({...args,action});
        if (ctx.host?.phase==='schedule') return handled(ctx.host.commit(tool));
        const host=chat(ctx.host);
        const {context,last}=host.turn;
        const sender=context.triggers[tool.source];
        if (!context.scheduleEnabled || !host.schedule || !actionSource(sender) ||
            sender.userId!==last.userId || sender.id!==host.sourceIds[tool.source])
          throw new BridgeError('CAPABILITY_DENIED','Invalid schedule source.');
        const text=await host.schedule(sender,tool,context,host.history,ctx.signal,host.active);
        await host.send([{type:'text',text}],ctx.signal,undefined,sender.id,()=>{
          if (!host.active()) throw new BridgeError('QQ_DENIED','Schedule access revoked.');
        });
        return {kind:'handled',outcome:'replied'};
      },
    });
  }
}

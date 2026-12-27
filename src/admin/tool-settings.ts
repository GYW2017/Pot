import { updateConfig } from '../shared/config-store.js';
import { z } from 'zod';
import { mainTools } from '../harness/main-tools.js';
import { maxRegisteredTools, toolPolicy, type ToolPolicy } from '../harness/tools.js';
import { toolName } from '../shared/tool-contract.js';
import { hash } from '../shared/storage.js';
import { InputError } from './transport/lifecycle.js';

const change=z.strictObject({
  version:z.string().length(64),
  group:z.string().length(64).optional(),
  model:z.string().length(64).optional(),
  outboundReview:z.boolean().optional(),
  disabled:z.array(toolName).max(maxRegisteredTools),
  providers:z.record(toolName,z.string().max(160)).optional(),
});
type Room={key:string;groupId:string};

export class ToolSettings {
  constructor(private readonly policy:ToolPolicy,private readonly file:string|undefined,
      private readonly rooms:()=>Room[],private readonly choices:()=>Record<string,string[]>,private readonly tools=mainTools,
      private readonly modelKey?:()=>string) {}

  snapshot() {
    const {disabled,byGroup,providers}=this.policy;
    const choices=this.choices();
    const current=this.modelKey?.();
    const models=[...new Set([...(current?[current]:[]),...Object.keys(this.policy.byModel)])];
    return {
      outboundReview:!!this.policy.outboundReview,
      editable:!!this.file,version:hash(JSON.stringify(toolPolicy.parse(this.policy))),names:this.tools.names(),titles:this.tools.titles(),disabled,choices,
      providers:Object.fromEntries(Object.keys(choices).map(name=>[name,providers[name] ?? ''])),
      models:Object.fromEntries(models.map(name=>[hash(name),{name,current:name===current,rule:this.policy.byModel[name]??{}}])),
      groups:Object.fromEntries(this.rooms().map(r=>[r.key,byGroup[r.groupId] ?? {}])),
    };
  }

  save(raw:unknown) {
    const data=change.parse(raw);
    const state=this.snapshot();
    if (data.disabled.some(name=>!state.names.includes(name))) throw new InputError('工具不存在。');
    const next=structuredClone(this.policy);
    const preserve=(old:string[]=[])=>[...new Set([...data.disabled,...old.filter(name=>!state.names.includes(name))])];
    if (data.model) {
      const model=state.models[data.model];
      if (!model || data.group || data.providers || data.outboundReview!==undefined) throw new InputError('请选择有效模型。');
      const rule=next.byModel[model.name] ?? {};
      next.byModel[model.name]={...rule,deny:preserve(rule.deny)};
    } else if (data.group) {
      const room=this.rooms().find(r=>r.key===data.group);
      if (!room || data.providers || data.outboundReview!==undefined) throw new InputError('请选择有效会话。');
      const rule=next.byGroup[room.groupId] ?? {};
      next.byGroup[room.groupId]={...rule,deny:preserve(rule.deny)};
    } else {
      if (data.outboundReview!==undefined) next.outboundReview=data.outboundReview;
      next.disabled=preserve(next.disabled);
      for (const [name,id] of Object.entries(data.providers ?? {})) {
        if (id && id===next.providers[name]) continue;
        if (!Object.hasOwn(state.choices,name) || (id && !state.choices[name]!.includes(id)))
          throw new InputError('当前未配置该供应方。');
        if (id) next.providers[name]=id;
        else delete next.providers[name];
      }
    }
    updateConfig(this.file, {
      previous:data.version, current:state.version,
      read:disk=>hash(JSON.stringify(toolPolicy.parse(disk.tools))),
      patch:disk=>{ disk.tools=next; },
      apply:()=>Object.assign(this.policy,next),
      conflict:'工具设置已变化，请重新载入。',
    });
  }
}

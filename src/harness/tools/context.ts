import { z } from 'zod';
import { maxImageBatch } from '../../shared/model-contract.js';
import { imageSelection } from '../image-query.js';
import { chat, handled, type MainToolRegistry } from './host.js';

const acknowledgement=z.string().trim().min(1).max(240).optional();

export function registerContext(tools:MainToolRegistry) {
  tools.register({
    agent:{reuse:true},name:'inspect_image',fields:['imageOptions'],title:'原图补查',
    description:'本轮问题需要识别人物、出处、文字或核对细节，已有描述不足时才查原图。'+
      '从 imageOptions 选择 source，images 填 all 或从 1 开始的图号，最多 8 张。目标不明先询问。'+
      '仅明确指定单张静态图的区域时可填 region，x/y 为左上角，width/height 为宽高，均按正向图 0 到 1 比例，不能越界。'+
      '确实还需要本人记忆且提供了记忆工具时可同时设 withMemory。acknowledgement 简述要核对的内容。',
    schema:imageSelection.extend({withMemory:z.boolean().optional(),acknowledgement}),
    isAvailable:t=>!!t.detailEnabled && !!t.imageOptions?.length,
    validate:({source,images,region,withMemory},t)=>{
      const row=t.imageOptions?.find(option=>option.source===source);
      if (!row || (withMemory && !t.ragEnabled)) return false;
      if (region && (images==='all' ? row.count : images.length)!==1) return false;
      return images==='all' ? row.count-(row.unavailable?.length??0)<=maxImageBatch :
        images.every(i=>i<=row.count && !row.unavailable?.includes(i));
    },
    execute:({acknowledgement,withMemory,...image},ctx)=>handled(chat(ctx.host).lookup({
      image,memory:!!withMemory,acknowledgement:acknowledgement??(withMemory?'我核对一下原图和之前的记录。':'我去看看原图。'),
    })),
  });
  tools.register({
    agent:{reuse:true},name:'recall_memory',fields:['recentTopics'],title:'查阅记忆',
    description:'当前问题确需回忆时，查询当前提问者在本会话的相关记忆。可从 recentTopics 选最多两个 ref 填入 refs。'+
      '查群内原话用 history_exact 或 history_fuzzy。不要公开个人画像。acknowledgement 简述要核对的内容。',
    schema:z.strictObject({refs:z.array(z.string().regex(/^C\d{2,}$/)).max(2).optional(),acknowledgement}),
    isAvailable:t=>!!t.ragEnabled,
    validate:({refs},t)=>!refs?.length || refs.every(id=>t.recentTopics?.some(row=>row.ref===id)),
    execute:({refs,acknowledgement},ctx)=>handled(chat(ctx.host).lookup({
      memory:true,refs,acknowledgement:acknowledgement??'我去翻一下之前的记录。',
    })),
  });
}

import { previewEdge } from '../../../shared/vision-input.js';
import manifest from './manifest.js';
import { z } from 'zod';
import { definePlugin } from '../../../harness/content/plugin.js';
import { BridgeError } from '../../../shared/errors.js';

export default definePlugin(manifest.id,z.strictObject({maxTokens:z.int().min(384).max(4096).default(512),
  previewEdge:previewEdge.default(1024)}),({maxTokens,previewEdge}, {models})=>{
  const adapter=models?.visionFor?.(manifest.id);
  const vision=adapter??models;
  function active() {
    if (!vision) throw new BridgeError('DISABLED','No vision model configured.');
    return vision;
  }
  return {
    image:{
      ready:()=>!!models && (models.roleReady?.('vision') ?? models.ready!==false),
      session:scope=>models?.visionSession?.(scope),
      describe:({digest},signal,context,group)=>active().describeImage(digest,signal,group,context,maxTokens,previewEdge),
    },
    detail:{
      // A new Pi handshake replaces the frozen route even on A -> B -> A.
      reviewGeneration:()=>models?.agentModels?.detail,
      ready:()=>!!models && (models.roleReady?.('detail') ?? models.ready!==false),
      reviewSticker:adapter?.reviewSticker && ((source,signal,scope)=>adapter.reviewSticker!(source.digest,signal,scope)),
      async inspect(images,query,signal,scope) {
        const ids=images.map(i=>i.digest);
        return ids.length===1 ? [await active().inspectImage(ids[0]!,query,signal,scope)]
          : active().inspectAlbum(ids,query,signal,scope);
      },
    },
  };
},{maxTokens:{label:'摘要输出上限（token）',min:384,max:4096,initial:512},
  previewEdge:{label:'自动识图长边（256–4096 像素，0 用原图）',min:0,max:4096,initial:1024}});

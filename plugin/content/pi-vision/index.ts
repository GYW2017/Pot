import manifest from './manifest.js';
import { z } from 'zod';
import { definePlugin } from '../../../harness/content/plugin.js';
import { BridgeError } from '../../../shared/errors.js';

export default definePlugin(manifest.id,z.strictObject({maxTokens:z.int().min(384).max(4096).default(512)}),({maxTokens}, {models})=>{
  const vision=models?.visionFor?.(manifest.id)??models;
  function active() {
    if (!vision) throw new BridgeError('DISABLED','No vision model configured.');
    return vision;
  }
  return {
    image:{
      ready:()=>!!models && (models.roleReady?.('vision') ?? models.ready!==false),
      session:scope=>models?.visionSession?.(scope),
      describe:({digest},signal,context,group)=>active().describeImage(digest,signal,group,context,maxTokens),
    },
    detail:{
      ready:()=>!!models && (models.roleReady?.('detail') ?? models.ready!==false),
      async inspect(images,query,signal,scope) {
        const ids=images.map(i=>i.digest);
        return ids.length===1 ? [await active().inspectImage(ids[0]!,query,signal,scope)]
          : active().inspectAlbum(ids,query,signal,scope);
      },
    },
  };
},{maxTokens:{label:'摘要输出上限（token）',min:384,max:4096,initial:512}});

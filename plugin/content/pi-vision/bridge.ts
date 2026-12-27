import { gifInfo } from '../../../bridge/image-file.js';
import { motionFrames } from '../../../bridge/gif.js';
import type { VisionAdapter } from '../../../bridge/provider-plugin.js';
import manifest from './manifest.js';

function originalDetail(payload: unknown) {
  const body = payload as { messages?: { content: unknown }[] };
  const blocks = body.messages?.at(-1)?.content;
  const images = Array.isArray(blocks) ? blocks.filter(block => block.type === 'image_url') : [];
  if (!images.length) throw new Error('Missing original image.');
  for (const block of images) block.image_url.detail = 'original';
  return payload;
}

export default {
  id:manifest.id,default:true,
  supports:(model,native)=>native || (model.provider==='deepseek' && model.id==='deepseek-flash'),
  async encode({files,provider,role,text,signal}) {
    const images:{type:'image';mimeType:string;data:string}[]=[];
    for (const {bytes,mimeType} of files) {
      images.push({type:'image',mimeType,data:bytes.toString('base64')});
      // Albums need exactly one block per source. Sample motion only for a single GIF.
      if (files.length===1 && mimeType==='image/gif' && (gifInfo(bytes)?.frames??0)>1) {
        const extra=await motionFrames(bytes,signal);
        if (extra.length) text+=' 第一张是原始 GIF，后面是同一动图按时间顺序的采样帧。重点说明前后变化、关键动作及可能表达的聊天语气，不要只讲第一帧或逐张罗列。';
        for (const frame of extra) images.push({type:'image',mimeType:'image/png',data:frame.toString('base64')});
      }
    }
    const question={type:'text' as const,text};
    return {
      samples:images.length,
      content:provider==='openai-codex' && role==='detail' ? [...images,question] : [question,...images],
      payload:provider==='deepseek' ? originalDetail : undefined,
    };
  },
} satisfies VisionAdapter;

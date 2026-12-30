import { projectImage } from '../../../shared/vision-projection.js';
import { stillWebp } from '../../../shared/media.js';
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
  async encode({files,provider,role,text,signal,previewEdge=1024,region}) {
    const images:{type:'image';mimeType:string;data:string}[]=[];
    let samples=0;
    for (const {bytes,mimeType} of files) {
      if (files.length===1 && (region || role==='vision' && previewEdge)) {
        const view=await projectImage(bytes,signal,previewEdge,region).catch(error=>{
          signal.throwIfAborted();
          // A requested crop must never quietly fall back to a different area.
          if (region) throw error;
          return undefined;
        });
        signal.throwIfAborted();
        if (view) {
          images.push({type:'image',mimeType:view.mimeType,data:view.bytes.toString('base64')});
          samples=view.samples;
          if (samples>1) text+=' 这是同一动图的 '+samples+' 帧拼图，每行两格，从左到右再从上到下，忽略末尾空格。概括关键动作和语气。';
          continue;
        }
      }
      images.push({type:'image',mimeType,data:bytes.toString('base64')});
      // Preserve the unmodified original for fine lettering. Some providers
      // see only the first frame of a WebP, so also send its temporal samples.
      if (role==='detail' && files.length===1 && mimeType==='image/webp' && !stillWebp(bytes)) {
        const view=await projectImage(bytes,signal,1024);
        if (!view || view.samples<2) throw Error('Animated WebP samples unavailable.');
        samples=view.samples;
        images.push({type:'image',mimeType:view.mimeType,data:view.bytes.toString('base64')});
        text+=' 第一张是原始 WebP，第二张是同一动图按时间顺序采样的 '+samples+' 帧拼图。每行两格，从左到右再从上到下，忽略末尾空格。结合原图核对文字和动作，不推测未采样的内容。';
      }
      // Albums need exactly one block per source. Sample motion only for a single GIF.
      if (files.length===1 && mimeType==='image/gif' && (gifInfo(bytes)?.frames??0)>1) {
        const extra=await motionFrames(bytes,signal);
        if (extra.length) text+=' 第一张是原始 GIF，后面是同一动图按时间顺序的采样帧。重点说明前后变化、关键动作及可能表达的聊天语气，不要只讲第一帧或逐张罗列。';
        for (const frame of extra) images.push({type:'image',mimeType:'image/png',data:frame.toString('base64')});
      }
    }
    const question={type:'text' as const,text};
    return {
      samples:samples || images.length,
      content:provider==='openai-codex' && role==='detail' ? [...images,question] : [question,...images],
      payload:provider==='deepseek' ? originalDetail : undefined,
    };
  },
} satisfies VisionAdapter;

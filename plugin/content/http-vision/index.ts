import { projectImage } from '../../../shared/vision-projection.js';
import { z } from 'zod';
import { definePlugin,type ImageSource } from '../../../harness/content/plugin.js';
import { parseRecognition, stickerReview } from '../../../harness/recognition.js';
import { imageType } from '../../../shared/media.js';
import { redactCredentials } from '../../../shared/sensitive-text.js';
import { BridgeError } from '../../../shared/errors.js';

const settings=z.strictObject({
  endpoint:z.string().url().refine(raw=>{
    const u=new URL(raw);
    return !u.username && !u.password && !u.hash && (u.protocol==='https:' ||
      (u.protocol==='http:' && ['127.0.0.1','[::1]'].includes(u.hostname)));
  }),
  timeoutSeconds:z.int().min(1).max(120).default(30),
  tasks:z.array(z.enum(['image','detail'])).min(1).default(['image']),
});
const description=z.object({summary:z.string().trim().min(1).max(480),sticker:z.unknown().optional(),
  samples:z.int().min(1).max(5).optional()});
const finding=z.object({status:z.enum(['observed','candidate','unknown']),
  label:z.string().max(100).optional(),basis:z.string().trim().min(1).max(400)});

export default definePlugin('http-vision',settings,({endpoint,timeoutSeconds,tasks})=>{
  async function request(images:ImageSource[],parent:AbortSignal,query?:unknown) {
    const signal=AbortSignal.any([parent,AbortSignal.timeout(timeoutSeconds*1000)]);
    try {
      const inputs=[];
      for (const source of images) {
        signal.throwIfAborted();
        const bytes=await source.read();
        inputs.push({mediaType:imageType(bytes),base64:bytes.toString('base64')});
      }
      signal.throwIfAborted();
      const response=await fetch(endpoint,{method:'POST',redirect:'error',credentials:'omit',signal,
        headers:{'content-type':'application/json'},body:JSON.stringify({task:query?'detail':'image',images:inputs,query})});
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw Error();
      }
      const reader=response.body.getReader();
      const chunks:Uint8Array[]=[];
      let size=0;
      for (;;) {
        const {value,done}=await reader.read();
        if (done) break;
        if ((size+=value.length)>65536) { await reader.cancel(); throw Error(); }
        chunks.push(value);
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    } catch {
      parent.throwIfAborted();
      throw new BridgeError(signal.aborted?'TIMEOUT':'IMAGE_UNAVAILABLE','Image resolver unavailable.');
    }
  }
  return {
    image:tasks.includes('image') ? {
      ready:()=>true,
      async describe(source,signal) {
        const row=description.parse(await request([source],signal));
        return {...parseRecognition(JSON.stringify(row)),samples:row.samples};
      },
    } : undefined,
    detail:tasks.includes('detail') ? {
      ready:()=>true,
      async reviewSticker(source,signal) {
        const result=await request([source],signal,{intent:'sticker_review'});
        return z.object({review:stickerReview}).parse(result).review;
      },
      async inspect(images,query,signal) {
        const {question,position,intent,region}=query;
        if (region) {
          if (images.length!==1) throw new BridgeError('IMAGE_UNAVAILABLE','Expected a single image.');
          const image=images[0]!;
          const crop=await projectImage(await image.read(),signal,0,region);
          if (!crop) throw new BridgeError('IMAGE_UNAVAILABLE','Invalid region.');
          images=[{...image,read:async()=>crop.bytes}];
        }
        const result=z.object({items:z.array(finding).length(images.length)})
          .parse(await request(images,signal,{question,position,intent}));
        return result.items.map(item=>({...item,basis:redactCredentials(item.basis),
          label:item.label && redactCredentials(item.label)}));
      },
    } : undefined,
  };
});

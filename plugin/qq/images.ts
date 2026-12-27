import https from 'node:https';
import { imageLimit, imageType, maxVoiceBytes } from '../../shared/media.js';
import { qqAgent } from '../../network/qq.js';
import { inputBytes,type DocumentSource } from '../../shared/documents.js';

import { imageUrl } from './media-url.js';
import type { ImageSource as QQImage } from '../../shared/channel.js';
export type { ImageSource as QQImage } from '../../shared/channel.js';
export { imageUrl };

// Use the same explicit proxy policy as QQ. Neither bot tokens nor cookies go to the CDN.
export async function downloadImage(source: QQImage, signal: AbortSignal) {
  const bytes=await download(source,signal,imageLimit);
  if (!imageType(bytes)) throw new Error('IMAGE_FORMAT');
  return bytes;
}

export function downloadAudio(source:import('../../shared/audio.js').AudioSource,signal:AbortSignal) {
  return download(source,signal,maxVoiceBytes);
}

export function downloadDocument(source:DocumentSource,signal:AbortSignal) {
  if (source.load) return source.load(signal).then(bytes=>{
    signal.throwIfAborted();
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length>inputBytes) throw new Error('IMAGE_SIZE');
    return bytes;
  });
  if (!source.url) throw new Error('IMAGE_URL');
  return download({...source,url:source.url},signal,inputBytes);
}

async function download(source:QQImage,signal:AbortSignal,limit:number) {
  if ((source.size ?? 0) > limit) throw new Error('IMAGE_SIZE');
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
  let url = imageUrl(source.url);
  for (let redirect = 0; redirect <= 2; redirect++) {
    deadline.throwIfAborted();
    const current = url;
    const res = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      const req = https.get(current, { agent: qqAgent(current.href), signal: deadline,
        headers: { 'Accept-Encoding': 'identity' } }, resolve);
      req.on('error', reject);
    });
    if (res.headers.location && [301, 302, 303, 307, 308].includes(res.statusCode ?? 0)) {
      res.destroy();
      url = imageUrl(new URL(res.headers.location, current).href);
      continue;
    }
    if (res.statusCode !== 200 || Number(res.headers['content-length']) > limit) {
      res.destroy();
      throw new Error('IMAGE_HTTP');
    }
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of res) {
      size += chunk.length;
      if (size > limit) throw new Error('IMAGE_SIZE');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks,size);
  }
  throw new Error('IMAGE_REDIRECT');
}

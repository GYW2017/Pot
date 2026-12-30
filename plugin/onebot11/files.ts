import http from 'node:http';
import https from 'node:https';
import { inputBytes } from '../../shared/documents.js';
import { qqAgent, qqProxy } from '../../network/qq.js';

type Open=(url:URL,signal:AbortSignal)=>Promise<import('node:http').IncomingMessage>;

// A refused or expired capability may be refreshed by its issuing peer.
// Keep size violations and unrelated HTTP failures out of that path.
export class FileLinkExpired extends Error {
  constructor() { super('ONEBOT_FILE_LINK_EXPIRED'); }
}

export function fileUrl(raw:unknown) {
  if (typeof raw!=='string' || raw.length>8192 || !URL.canParse(raw)) throw new Error('ONEBOT_FILE_URL');
  const url=new URL(raw);
  // NTQQ can return a plaintext endpoint on 443 or 8080. Do not allow
  // arbitrary ports or extend this exception to the general media CDN.
  const portAllowed=!url.port || url.port==='8080' || (url.protocol==='http:' && url.port==='443');
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password || !portAllowed || url.hash ||
      !/(?:^|\.)(?:ftn\.qq\.com|nt\.qq\.com\.cn)$/i.test(url.hostname)) throw new Error('ONEBOT_FILE_URL');
  return url;
}

function open(url:URL,signal:AbortSignal) {
  return new Promise<import('node:http').IncomingMessage>((resolve,reject)=>{
    // The general QQ agent enforces TLS. Only previously validated file
    // capabilities may use plaintext HTTP, including over a configured proxy.
    const headers={'Accept-Encoding':'identity',Host:url.host};
    const proxy=url.protocol==='http:' && qqProxy!=='direct' ? new URL(qqProxy) : undefined;
    const client=(proxy??url).protocol==='https:' ? https : http;
    const options={keepAlive:false,proxyEnv:{}};
    const request=url.protocol==='https:'
      ? https.get(url,{agent:qqAgent(url.href),signal,headers},resolve)
      : client.get(proxy??url,{
          agent:new client.Agent(options),signal,headers,
          ...(proxy && {path:url.href}),
        },resolve);
    request.on('error',reject);
  });
}

// File links are opaque, short-lived capabilities returned by the current
// OneBot peer. Validate every redirect and never accept local file paths.
export async function downloadOneBotFile(raw:unknown,size:number|undefined,signal:AbortSignal,get:Open=open) {
  if ((size??0)>inputBytes) throw new Error('ONEBOT_FILE_SIZE');
  const deadline=AbortSignal.any([signal,AbortSignal.timeout(12000)]);
  let url=fileUrl(raw);
  for(let redirect=0;redirect<=2;redirect++) {
    deadline.throwIfAborted();
    const current=url;
    const response=await get(current,deadline);
    if (response.headers.location && [301,302,303,307,308].includes(response.statusCode??0)) {
      response.destroy();
      url=fileUrl(new URL(response.headers.location,current).href);
      if (current.protocol==='https:' && url.protocol==='http:') throw new Error('ONEBOT_FILE_URL');
      continue;
    }
    if (Number(response.headers['content-length'])>inputBytes) {
      response.destroy();
      throw new Error('ONEBOT_FILE_SIZE');
    }
    if (response.statusCode!==200) {
      response.destroy();
      if ([401,403,410].includes(response.statusCode??0)) throw new FileLinkExpired();
      throw new Error('ONEBOT_FILE_HTTP');
    }
    let length=0;
    const chunks:Buffer[]=[];
    for await (const chunk of response) {
      length+=chunk.length;
      if (length>inputBytes) {response.destroy();throw new Error('ONEBOT_FILE_SIZE');}
      chunks.push(chunk);
    }
    if (!length) throw new Error('ONEBOT_FILE_EMPTY');
    return Buffer.concat(chunks,length);
  }
  throw new Error('ONEBOT_FILE_REDIRECT');
}

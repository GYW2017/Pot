import http from 'node:http';
import https from 'node:https';
import { inputBytes } from '../../shared/documents.js';
import { qqAgent } from '../../network/qq.js';

type Open=(url:URL,signal:AbortSignal)=>Promise<import('node:http').IncomingMessage>;

export function fileUrl(raw:unknown) {
  if (typeof raw!=='string' || raw.length>8192 || !URL.canParse(raw)) throw new Error('ONEBOT_FILE_URL');
  const url=new URL(raw);
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.port ||
      !/(?:^|\.)ftn\.qq\.com$/i.test(url.hostname)) throw new Error('ONEBOT_FILE_URL');
  return url;
}

function open(url:URL,signal:AbortSignal) {
  return new Promise<import('node:http').IncomingMessage>((resolve,reject)=>{
    const get=url.protocol==='https:' ? https.get : http.get;
    const request=get(url,{agent:qqAgent(url.href),signal,headers:{'Accept-Encoding':'identity'}},resolve);
    request.on('error',reject);
  });
}

// FTN links are opaque, short-lived capabilities returned by the current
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
      continue;
    }
    if (response.statusCode!==200 || Number(response.headers['content-length'])>inputBytes) {
      response.destroy();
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

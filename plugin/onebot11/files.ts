import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { inputBytes } from '../../shared/documents.js';
import { qqAgent, qqProxy } from '../../network/qq.js';

type Open=(url:URL,signal:AbortSignal)=>Promise<import('node:http').IncomingMessage>;

function publicIp(host:string) {
  const bare=host.startsWith('[') && host.endsWith(']') ? host.slice(1,-1) : host;
  const kind=isIP(bare);
  if (kind===4) {
    const [a,b,c]=bare.split('.').map(Number) as [number,number,number,number];
    return a!==0 && a!==10 && a!==127 && a<224 &&
      !(a===100 && (b&0xc0)===64) &&
      !(a===169 && b===254) &&
      !(a===172 && (b&0xf0)===16) &&
      !(a===192 && ((b===0 && (c===0 || c===2)) || (b===88 && c===99) || b===168)) &&
      !(a===198 && (b===18 || b===19 || (b===51 && c===100))) &&
      !(a===203 && b===0 && c===113);
  }
  if (kind!==6 || bare.includes('.')) return false;
  // URL normalizes IPv6 literals. Accept only global unicast 2000::/3,
  // excluding Teredo, benchmarking, documentation and 6to4 ranges.
  const [left='',right='']=bare.toLowerCase().split('::');
  if (!left) return false;
  const head=left.split(':').filter(Boolean);
  const tail=right ? right.split(':').filter(Boolean) : [];
  const groups=[...head,...Array<string>(Math.max(0,8-head.length-tail.length)).fill('0'),...tail]
    .map(g=>parseInt(g,16));
  const [h0=0,h1=0,h2=0]=groups;
  return (h0&0xe000)===0x2000 && h0!==0x2002 &&
    !(h0===0x2001 && (h1===0 || h1===0x0db8 || (h1===2 && h2===0)));
}

function allowedFtnUrl(url:URL) {
  const port=url.port ? Number(url.port) : 0;
  if (port && port!==80 && port!==443 && (port<1024 || port>65535)) return false;
  if (/(?:^|\.)ftn\.qq\.com$/i.test(url.hostname)) return true;
  if (/(?:^|\.)nt\.qq\.com\.cn$/i.test(url.hostname))
    return /^\/(?:ftn_handler\/|download\b)/i.test(url.pathname);
  return publicIp(url.hostname) &&
    /^\/(?:ftn_handler\/|asn\.com\/qqdownloadftnv5(?:\/|$))/i.test(url.pathname);
}

export function fileUrl(raw:unknown) {
  if (typeof raw!=='string' || raw.length>8192 || !URL.canParse(raw)) throw new Error('ONEBOT_FILE_URL');
  const url=new URL(raw);
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.hash ||
      !allowedFtnUrl(url)) throw new Error('ONEBOT_FILE_URL');
  return url;
}

function open(url:URL,signal:AbortSignal) {
  return new Promise<import('node:http').IncomingMessage>((resolve,reject)=>{
    // The general QQ agent enforces TLS. Only previously validated FTN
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

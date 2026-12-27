import profile from './profile.js';
import type { SearchAdapter } from '../../../bridge/provider-plugin.js';
import { z } from 'zod';
import { BridgeError, webQuery, webResult, type WebResult } from '../../../bridge/protocol.js';

const response = z.object({results:z.array(z.unknown()).max(50)});
const row = z.object({
  title:z.string(),url:z.string(),
  summary:z.string().nullish(),snippet:z.string().nullish(),date:z.string().nullish(),
});
function clean(value:string, limit:number) {
  return value.replace(/[\p{Cc}\p{Cf}]/gu,' ').replace(/\s+/g,' ').trim().slice(0,limit);
}

// Only the fixed DeepSeek endpoint receives its provider key.
async function run(query:string,signal:AbortSignal,apiKey=process.env.DEEPSEEK_API_KEY) {
  const key=apiKey?.trim();
  if (!key) throw new BridgeError('NO_KEY','DeepSeek key missing.');
  const res=await fetch('https://api.deepseek.com/v1/tools/search',{
    method:'POST',signal,redirect:'error',
    headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},
    body:JSON.stringify({query:webQuery.parse(query),count:6,need_content:false}),
  });
  if (!res.ok) {
    await res.body?.cancel();
    const status:Record<number,string>={401:'AUTH_FAILED',402:'INSUFFICIENT_BALANCE',429:'RATE_LIMITED'};
    throw new BridgeError(status[res.status] ?? 'SEARCH_HTTP_'+res.status,'Web search unavailable.');
  }
  const bytes:Uint8Array[]=[];
  let size=0;
  if (!res.body) throw new BridgeError('SEARCH_RESPONSE','Missing search response.');
  for await (const part of res.body) {
    size+=part.byteLength;
    if (size>1024*1024) throw new BridgeError('SEARCH_RESPONSE','Search response exceeds limit.');
    bytes.push(part);
  }
  const data=response.parse(JSON.parse(Buffer.concat(bytes).toString('utf8')));
  const results:WebResult[]=[];
  for (const raw of data.results) {
    const hit=row.safeParse(raw).data;
    if (!hit || !URL.canParse(hit.url) || results.some(r=>r.url===hit.url)) continue;
    const item=webResult.safeParse({
      title:clean(hit.title,180),url:hit.url,
      date:hit.date?.match(/^\d{4}-\d\d-\d\d/)?.[0],
      summary:clean(hit.summary || hit.snippet || '',600),
    });
    if (item.success) results.push(item.data);
    if (results.length===6) break;
  }
  if (!results.length && data.results.length) throw new BridgeError('SEARCH_RESPONSE','No usable search result.');
  return {results};
}

export default {
  profile,mode:profile.mode,run,
  supports:model=>model.provider===profile.provider && /^https:\/\/api\.deepseek\.com(?:\/|$)/.test(model.baseUrl),
} satisfies SearchAdapter;

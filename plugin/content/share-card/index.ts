import { z } from 'zod';
import { definePlugin } from '../../../harness/content/plugin.js';
import { parseShareCard } from '../../../harness/share-card.js';

export default definePlugin('share-card',z.strictObject({
  timeoutSeconds:z.int().min(1).max(30).default(30),
}),({timeoutSeconds})=>({
  card:(url,fetch,signal)=>parseShareCard(url,fetch,AbortSignal.any([signal,AbortSignal.timeout(timeoutSeconds*1000)])),
}),{timeoutSeconds:{label:'卡片抓取超时（秒）',min:1,max:30,initial:30}});

import { z } from 'zod';
import { definePlugin } from '../../../harness/content/plugin.js';
import { extractDocumentText } from '../../../harness/documents/extract.js';

export default definePlugin('local-document',z.strictObject({
  maxChars:z.int().min(1024).max(131072).default(131072),
}),({maxChars})=>({
  send:{document:async bytes=>Buffer.from(bytes)},
  async document(bytes,format,signal,page) {
    const result=await extractDocumentText(bytes,format,signal,page);
    if (result.text.length<=maxChars) return result;
    return {text:result.text.slice(0,maxChars).replace(/[\ud800-\udbff]$/u,''),truncated:true};
  },
}),{maxChars:{label:'单次提取字符上限',min:1024,max:131072,initial:131072}});

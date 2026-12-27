import { z } from 'zod';
import { definePlugin } from '../../../harness/content/plugin.js';

export default definePlugin('pi-stt',z.strictObject({maxSeconds:z.int().min(1).max(60).default(60)}),({maxSeconds}, {models})=>({
  audio:{
    supports:(type,task)=>task==='transcribe' && type==='audio/pcm' && !!models?.roleReady('stt'),
    accepts:input=>input.data.length<=maxSeconds*32000,
    async analyze(input,signal) {
      if (!models || input.task!=='transcribe' || input.mediaType!=='audio/pcm') return {status:'unsupported'};
      if (input.data.length>maxSeconds*32000) return {status:'unsupported'};
      const text=await models.transcribe(Buffer.from(input.data),signal);
      return !text || text==='[inaudible]' ? {status:'unavailable'} : {status:'ok',text};
    },
  },
}),{maxSeconds:{label:'最长转写时长（秒）',min:1,max:60,initial:60}});

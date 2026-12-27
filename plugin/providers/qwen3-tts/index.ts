import type { ServicePlugin } from '../../../harness/service-plugin.js';
import { BridgeError } from '../../../shared/errors.js';
import { maxVoiceBytes } from '../../../shared/media.js';

const unavailable=()=>new BridgeError('VOICE_SERVICE','Voice service unavailable.');
export default {
  id:'qwen3-tts',
  voice:{
    default:true,defaultPort:8091,usesModel:false,
    async render({port,voice},input,abort,local) {
      const probe=AbortSignal.any([abort,AbortSignal.timeout(3000)]);
      const models=JSON.parse((await local(port,'/v1/models',probe)).toString());
      if (!Array.isArray(models.data) || !models.data.some((model:{id?:unknown;root?:unknown})=>
        model?.id==='qwen3-tts' && typeof model.root==='string' && model.root.endsWith('-Base'))) throw unavailable();
      const names=JSON.parse((await local(port,'/v1/audio/voices',probe)).toString()).voices;
      if (!Array.isArray(names) || !names.includes(voice)) throw unavailable();
      return local(port,'/v1/audio/speech',abort,{
        model:'qwen3-tts',task_type:'Base',language:'Chinese',voice,input,response_format:'wav',
      },maxVoiceBytes);
    },
  },
} satisfies ServicePlugin;

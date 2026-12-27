import type { ServicePlugin } from '../../../harness/service-plugin.js';
import { maxVoiceBytes } from '../../../shared/media.js';

export default {
  id:'openai-compatible',
  voice:{
    defaultPort:8000,usesModel:true,
    render:({port,voice,model},input,signal,request)=>
      request(port,'/v1/audio/speech',signal,{model:model??'tts-1',voice,input,response_format:'wav'},maxVoiceBytes),
  },
} satisfies ServicePlugin;

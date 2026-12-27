import { BridgeError } from '../../../shared/errors.js';
import type { SpeechAdapter } from '../../../shared/speech-plugin.js';
import manifest,{target} from './manifest.js';

export default {
  id:manifest.id,
  default:true,defaultTarget:target,
  requiresOAuth:true,
  supports:model=>model.provider===target.provider && model.id===target.model &&
    model.api==='openai-codex-responses' && model.baseUrl==='https://chatgpt.com/backend-api',
  encode,
} satisfies SpeechAdapter;

// This wire extension is specific to the ChatGPT Responses endpoint.
function encode(pcm:Buffer) {
  const header=Buffer.from('524946460000000057415645666d74201000000001000100803e0000007d0000020010006461746100000000','hex');
  header.writeUInt32LE(pcm.length+36,4);
  header.writeUInt32LE(pcm.length,40);
  const url='data:audio/wav;base64,'+Buffer.concat([header,pcm]).toString('base64');
  return (payload:unknown)=>{
    const {input}=payload as {input?:{role:string;content:unknown}[]};
    const user=input?.findLast(item=>item.role==='user');
    if (!user) throw new BridgeError('INVALID_REQUEST','Missing speech input.');
    const items=typeof user.content==='string' ? [{type:'input_text',text:user.content}] : user.content;
    if (!Array.isArray(items) || items.some(item=>item.type!=='input_text'))
      throw new BridgeError('INVALID_REQUEST','Unexpected speech input.');
    user.content=[...items,{type:'input_audio',audio_url:url}];
    return payload;
  };
}

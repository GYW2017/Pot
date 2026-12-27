import type { Model } from '@earendil-works/pi-ai';
import { BridgeError,type Completion } from './protocol.js';
import { codexSpeech } from './agent-models.js';

// Pi's message types currently expose text and images. Append one audio item
// at the Responses boundary, never to a reusable chat transcript.
export function withSpeech(request:Completion,model:Model<string>,native:boolean) {
  if (request.role!=='stt' && request.audioPcm===undefined) return;
  if (!native || !codexSpeech(model) || request.role!=='stt' || !request.audioPcm ||
      request.tools || request.sessionId || request.webSearch || request.imageSha256 || request.jsonObject ||
      request.messages.length!==1 || request.messages[0]?.role!=='user')
    throw new BridgeError('DISABLED','Speech requires an isolated audio request.');
  const pcm=Buffer.from(request.audioPcm,'base64');
  if (!pcm.length || pcm.length>16000*2*60 || pcm.length%2)
    throw new BridgeError('INVALID_REQUEST','Invalid speech samples.');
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

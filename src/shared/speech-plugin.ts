import type { ModelTarget } from '../harness/contracts.js';

// Public, credential-free contract. A bridge adapter owns its wire format.
// Only the isolated Pi subprocess can authenticate and perform the request.
export interface SpeechAdapter {
  id:string;
  default?:boolean;
  defaultTarget:ModelTarget;
  requiresOAuth?:boolean;
  supports(model:{provider:string;id:string;api:string;baseUrl:string}):boolean;
  encode(pcm:Buffer):(payload:unknown)=>unknown;
}

export interface SpeechInvocation {
  plugin:string;
  target:ModelTarget;
  instruction:string;
  question:string;
}

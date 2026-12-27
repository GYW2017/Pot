import type { ContentManifest } from '../../../harness/content/manifest.js';

export const target={provider:'openai-codex',model:'gpt-6.3-astra',reasoning:'low',maxTokens:1024} as const;

export default {
  id:'chatgpt-stt',label:'ChatGPT 语音转写',instance:'speech',
  aliases:['pi-stt'],autoInstall:true,roles:{audio:'stt'},
} as const satisfies ContentManifest;

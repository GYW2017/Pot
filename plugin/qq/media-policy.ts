import { compatibleImage } from './upload-image.js';
import { qqVoice } from './voice.js';

// Also used for raw gateway calls without a host content registry.
export const standardMedia={send:{audio:qqVoice,image:async (bytes:Buffer)=>bytes},retryImage:compatibleImage};

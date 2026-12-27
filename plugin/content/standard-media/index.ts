import { z } from 'zod';
import { definePlugin } from '../../../harness/content/plugin.js';
import { qqVoice } from '../../qq/voice.js';

// The platform still validates its final envelope and upload limits.
export default definePlugin('standard-media',z.strictObject({}),()=>({
  send:{
    image:async bytes=>bytes,
    audio:qqVoice,
  },
}));

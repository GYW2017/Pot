import { z } from 'zod';
import { definePlugin } from '../../../harness/content/plugin.js';
import { compatibleImage } from '../../qq/upload-image.js';

export default definePlugin('compatible-image',z.strictObject({}),()=>({
  send:{image:async (bytes,signal)=>await compatibleImage(bytes,signal) ?? bytes},
}));

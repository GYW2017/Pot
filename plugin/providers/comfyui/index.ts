import { join } from 'node:path';
import type { ServicePlugin } from '../../../harness/service-plugin.js';
import { comfyProviders } from '../../comfyui/index.js';

export default {
  id:'comfyui',draw:root=>comfyProviders(join(root,'comfyui.json')),
} satisfies ServicePlugin;

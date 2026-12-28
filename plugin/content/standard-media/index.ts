import { z } from 'zod';
import { definePlugin } from '../../../harness/content/plugin.js';
import { standardMedia } from '../../qq/media-policy.js';

export default definePlugin('standard-media',z.strictObject({}),()=>standardMedia);

import type { ContentManifest } from '../../../harness/content/manifest.js';

export default {
  id:'compatible-image',label:'兼容图片编码',instance:'compatible',
  autoInstall:true,
} as const satisfies ContentManifest;

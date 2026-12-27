import type { ContentManifest } from '../../../harness/content/manifest.js';

export default {
  id:'http-vision',label:'HTTP 图像服务',instance:'http',editor:'http-image',
} as const satisfies ContentManifest;

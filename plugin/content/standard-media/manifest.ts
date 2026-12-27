import type { ContentManifest } from '../../../harness/content/manifest.js';

export default {
  id:'standard-media',label:'标准媒体',instance:'standard',
  autoInstall:true,send:['image','audio'],
} as const satisfies ContentManifest;

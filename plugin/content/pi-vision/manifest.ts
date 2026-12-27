import type { ContentManifest } from '../../../harness/content/manifest.js';

export default {
  id:'pi-vision',label:'Pi 视觉模型',instance:'pi',
  resolve:['image','detail'],roles:{image:'vision',detail:'detail'},
} as const satisfies ContentManifest;

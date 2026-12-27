import type { ContentManifest } from '../../../harness/content/manifest.js';

export default {
  id:'share-card',label:'公开分享链接',instance:'share',hint:'B 站视频与 X 帖子',
  resolve:['card'],
} as const satisfies ContentManifest;

import type { ContentManifest } from '../../../harness/content/manifest.js';

export default {
  id:'local-document',label:'本机文档解析',instance:'local',hint:'文本、PDF、DOCX',
  resolve:['document'],send:['document'],
} as const satisfies ContentManifest;

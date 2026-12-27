import { mediaType, type MediaSegment } from '../../../shared/content.js';
import type { AssetRef, ImageSource, SegmentOrigin } from '../../../shared/channel.js';
import { attachmentName, inputBytes, inputFormat, type DocumentSource } from '../../../shared/documents.js';
import { imageUrl } from '../media-url.js';
import { attachment, type Attachment } from './schema.js';

type ContentParser = (raw:Attachment, asset:AssetRef, origin:SegmentOrigin, trustedQuote:boolean) => void;
const mime = /^[a-z0-9][a-z0-9!#$&^_.+-]*(?:\/[a-z0-9][a-z0-9!#$&^_.+-]*)?$/;

// Keep download handles outside Message. Registering a handle performs no I/O.
export class Attachments {
  readonly assets:AssetRef[] = [];
  readonly images:ImageSource[] = [];
  readonly documents:DocumentSource[] = [];
  readonly audio:import('../../../shared/audio.js').AudioSource[]=[];
  private readonly urls = new Map<string, string | undefined>();
  clipped = false;

  constructor(private readonly id:string) {}

  private readonly parsers:Record<MediaSegment['type'], ContentParser> = {
    image: (raw, asset) => {
      if (!/^image(?:\/(?:jpeg|jpg|gif|png|webp))?$/.test(asset.kind)) {
        asset.description='该图片格式不支持解析';
      } else if (raw.url) {
        this.urls.set(raw.url, asset.path);
        this.images.push({id:asset.id, url:raw.url, size:raw.size});
      } else asset.description='图片缺少可用来源';
      if (asset.description) asset.unavailable=true;
    },
    video: (_, asset) => {
      asset.description='视频不支持解析';
    },
    voice: (raw,asset,origin) => {
      asset.description='语音不支持解析';
      if (origin!=='author') return;
      for (const source of [raw.url,raw.voice_wav_url]) {
        if (!source) continue;
        try {
          this.audio.push({id:asset.id,url:imageUrl(source).href,size:source===raw.url ? raw.size:undefined});
          break;
        } catch { /* Skip an invalid handle. Never use platform transcripts. */ }
      }
    },
    file: (raw, asset, origin, trustedQuote) => {
      const format=inputFormat(attachmentName(raw.filename,raw.file_name),asset.kind);
      if (!format) asset.description='文件不支持解析';
      else if (origin!=='author' && !trustedQuote) asset.description='嵌套文件不支持解析';
      else if ((raw.size ?? 0)>inputBytes) asset.description='文件超出读取上限';
      else {
        try {
          const url=imageUrl(raw.url ?? '').href;
          this.documents.push({id:asset.id,format,url,size:raw.size,...(trustedQuote && {quoted:true as const})});
        } catch { asset.description='文件缺少可用来源'; }
      }
    },
  };

  add(input:unknown, path:string, origin:SegmentOrigin, skipInline=false,trustedQuote=false) {
    if (this.assets.length>=32) { this.clipped=true; return; }
    const raw=attachment.safeParse(input).data ?? {};
    const type=raw.content_type?.split(';',1)[0]?.trim().toLowerCase() || 'file';
    const kind=type.length<=100 && mime.test(type) ? type : 'file';
    const media=mediaType(kind);
    if (media==='image' && raw.url && this.urls.has(raw.url) &&
        (skipInline || (path && this.urls.get(raw.url)===path))) return;
    const asset:AssetRef = {id:this.id+'.'+this.assets.length,kind};
    if (path) asset.path=path;
    if (origin==='quoted' || origin==='forwarded') asset.quoted=true;
    this.parsers[media](raw,asset,origin,trustedQuote);
    this.assets.push(asset);
    return {type:media,origin,assetId:asset.id,...(path && {path})};
  }
}

import { IdleCache, hour } from '../../../shared/idle-cache.js';
import { createHash } from 'node:crypto';
import https from 'node:https';
import { qqAgent } from '../../../network/qq.js';
import { BridgeError, MaterialUploadRejected } from '../../../shared/errors.js';
import { fingerprint, imageType, imageLimit } from '../../../shared/media.js';

export type Json=Record<string,unknown>;
export type MaterialUpload=(url:URL,data:Buffer,contentType:string,signal:AbortSignal)=>Promise<string>;
type Options={
  post:(path:string,body:Json)=>Promise<Json>;
  put:MaterialUpload;
  signal:AbortSignal;
  check:()=>void;
};
const invalid=()=>new MaterialUploadRejected();
const link=/^qqbot-media:\/\/image\/v1\/[A-Za-z0-9._~+=%-]{1,2048}$/;

function destination(raw:unknown) {
  if (typeof raw!=='string' || raw.length>8192 || !URL.canParse(raw)) throw invalid();
  const url=new URL(raw);
  if (url.protocol!=='https:' || url.port || url.username || url.password || url.hash ||
      !/^[a-z0-9-]+\.cos\.[a-z0-9-]+\.myqcloud\.com$/.test(url.hostname)) throw invalid();
  return url;
}

// A signed COS URL is a one-use transport capability. No API token, redirects,
// response body or signed URL leaves this adapter.
export const putMaterial:MaterialUpload=(url,data,contentType,signal)=>new Promise((resolve,reject)=>{
  const request=https.request(url,{method:'PUT',agent:qqAgent(url.href),signal,
    headers:{'Content-Type':contentType,'Content-Length':data.length}},res=>{
    const tag=res.headers.etag?.replace(/^"|"$/g,'');
    res.on('error',()=>reject(invalid()));
    res.on('end',()=>{
      if (res.statusCode!==200 || !tag) return reject(invalid());
      resolve(tag);
    });
    res.resume();
  });
  request.on('error',()=>reject(invalid()));
  request.end(data);
});

type Image={data:Buffer;mime:string;width:number;height:number;key:string};

async function inspect(data:Buffer):Promise<Image> {
  const mime=imageType(data);
  if (!mime || data.length>10*1024*1024) throw new BridgeError('QQ_IMAGE_SIZE','Invalid Markdown image.');
  const {default:sharp}=await import('sharp');
  const info=await sharp(data,{limitInputPixels:33554432,failOn:'error'}).metadata();
  const rotated=(info.orientation ?? 0)>=5;
  const width=rotated ? info.pageHeight ?? info.height : info.width;
  const height=rotated ? info.width : info.pageHeight ?? info.height;
  if (!width || !height || 'image/'+info.format!==mime) throw invalid();
  return {data,mime,width,height,key:fingerprint(data)};
}

// Official Markdown materials are account-scoped. Reuse only within this
// gateway and destination. Do not persist signed links or retain image bytes.
export type MaterialBatch={items:string[];confirm:()=>void;invalidate:()=>void};
export class Materials {
  private readonly cache=new IdleCache<string,{url:string}>(24*hour);
  clear() { this.cache.clear(); }

  async render(group:string,buffers:Buffer[],io:Options):Promise<MaterialBatch> {
    if (buffers.reduce((n,data)=>n+data.length,0)>imageLimit)
      throw new BridgeError('QQ_IMAGE_SIZE','Album too large.');
    const images:Image[]=[];
    try {
      for (const bytes of buffers) {
        io.check();
        images.push(await inspect(bytes));
      }
      const items:string[]=[];
      const used=new Map<string,{url:string}>();
      for (const image of images) {
        io.check();
        const key=group+':'+image.key;
        let entry=this.cache.peek(key);
        if (!entry) {
          entry={url:await this.upload(image,io)};
          io.check();
          this.cache.set(key,entry);
        }
        used.set(key,entry);
        items.push('![图片 #'+image.width+'px #'+image.height+'px]('+entry.url+')');
      }
      // Only a confirmed message renews reuse. A late result for a superseded
      // upload must not touch the replacement or another conversation.
      const settle=(success:boolean)=>{
        for (const [key,entry] of used) {
          if (this.cache.peek(key)!==entry) continue;
          if (success) this.cache.set(key,entry);
          else this.cache.delete(key);
        }
        used.clear();
      };
      return {items,confirm:()=>settle(true),invalidate:()=>settle(false)};
    } catch (error) {
      io.signal.throwIfAborted();
      if (error instanceof BridgeError) throw error;
      throw invalid();
    }
  }

  private async upload({data,mime,key}:Image,io:Options) {
    const md5=createHash('md5').update(data).digest('hex');
    const prepared=await io.post('/v2/media-images/prepare',{
      file_name:key+'.'+(mime==='image/jpeg'?'jpg':mime.slice(6)),file_size:data.length,content_type:mime,
      md5,sha1:createHash('sha1').update(data).digest('hex'),
    });
    const id=prepared.upload_id;
    if (typeof id!=='string' || !id || id.length>1024) throw invalid();
    io.check();
    const tag=await io.put(destination(prepared.presigned_url),data,mime,io.signal);
    if (tag.toLowerCase()!==md5) throw invalid();
    io.check();
    const done=await io.post('/v2/media-images/complete',{upload_id:id,md5});
    if (typeof done.url!=='string' || !link.test(done.url)) throw invalid();
    return done.url;
  }
}

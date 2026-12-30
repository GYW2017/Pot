import { animatedPng, imageLimit } from './media.js';
import { imageRegion, type ImageRegion } from './vision-input.js';

const options={limitInputPixels:48_000_000,failOn:'error' as const};
const png='image/png';

// A positive subpixel extent can round back to its starting coordinate.
function pixelRange(size:number,start:number,span:number) {
  const offset=Math.min(size-1,Math.floor(size*start));
  const end=Math.min(size,Math.ceil(size*(start+span)));
  return {offset,length:Math.max(1,end-offset)};
}

// A model-only derivative. Never replace, re-key or extend the original file.
export async function projectImage(bytes:Buffer,signal:AbortSignal,edge:number,region?:ImageRegion) {
  signal.throwIfAborted();
  if (!edge && !region) return;
  // sharp can report only the default still for APNG. Preserve the entire
  // animation for the model and never crop a frame chosen implicitly.
  if (animatedPng(bytes)) {
    if (region) throw Error('Region requires a still image.');
    return;
  }
  const {default:sharp}=await import('sharp');
  const meta=await sharp(bytes,options).metadata();
  const swap=(meta.orientation??1)>=5;
  const width=swap ? meta.height : meta.width, height=swap ? meta.width : meta.height;
  const pages=meta.pages??1;
  signal.throwIfAborted();
  if (region) {
    const r=imageRegion.parse(region);
    const {offset:left,length:w}=pixelRange(width,r.x,r.width);
    const {offset:top,length:h}=pixelRange(height,r.y,r.height);
    if (pages>1 || w*h>12_000_000) throw Error('Region exceeds the still image budget.');
    const data=await sharp(bytes,options).autoOrient().extract({left,top,width:w,height:h})
      .png().timeout({seconds:5}).toBuffer();
    signal.throwIfAborted();
    if (data.length>imageLimit) throw Error('Image region too large.');
    return {bytes:data,mimeType:png,samples:1};
  }
  if (pages===1) {
    if (Math.max(width,height)<=edge) return;
    const view=sharp(bytes,options).autoOrient().resize({width:edge,height:edge,fit:'inside',withoutEnlargement:true});
    const jpeg=meta.format==='jpeg';
    const data=await (jpeg ? view.jpeg({quality:88}) : view.png()).timeout({seconds:5}).toBuffer();
    signal.throwIfAborted();
    if (data.length>imageLimit) return;
    return {bytes:data,mimeType:jpeg?'image/jpeg':png,samples:1};
  }
  if (pages>1200 || width*height>4_000_000 || width*height*pages>120_000_000) return;
  const samples=Math.min(4,pages),cols=2,rows=Math.ceil(samples/cols);
  const scale=Math.min(1,edge/cols/width,edge/rows/height);
  const w=Math.max(1,Math.floor(width*scale)),h=Math.max(1,Math.floor(height*scale));
  const tiles=[];
  for (let i=0;i<samples;i++) {
    signal.throwIfAborted();
    const page=Math.round(i*(pages-1)/(samples-1));
    const input=await sharp(bytes,{...options,page,pages:1}).autoOrient().resize(w,h,{fit:'fill'})
      .png().timeout({seconds:2}).toBuffer();
    tiles.push({input,left:(i%cols)*w,top:Math.floor(i/cols)*h});
  }
  signal.throwIfAborted();
  // Keep both white and black lettering visible on transparent frames.
  const data=await sharp({create:{width:w*cols,height:h*rows,channels:4,background:'#808080'}})
    .composite(tiles).png().timeout({seconds:3}).toBuffer();
  signal.throwIfAborted();
  if (data.length>imageLimit) return;
  return {bytes:data,mimeType:png,samples};
}

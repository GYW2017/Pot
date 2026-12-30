import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import adapter from '../../bin/plugin/content/pi-vision/bridge.js';
import {imageRegion} from '../../bin/shared/vision-input.js';
import {requestSchema} from '../../bin/bridge/protocol.js';
import {fingerprint} from '../../bin/shared/media.js';
import {imageSelection,planImages,imageSources} from '../../bin/harness/image-query.js';

const sharp=createRequire(new URL('../../bin/package.json',import.meta.url))('sharp');
const project=(bytes,mimeType,opts={})=>adapter.encode({files:[{bytes,mimeType}],provider:'openai-codex',
  role:'vision',signal:new AbortController().signal,text:'question',...opts});
const image=result=>Buffer.from(result.content.find(b=>b.type==='image').data,'base64');

test('preview sizing is opt-out and original details stay byte identical',async()=>{
  const bytes=await sharp({create:{width:2048,height:1024,channels:3,background:'red'}}).png().toBuffer();
  const id=fingerprint(bytes);
  const view=await sharp(image(await project(bytes,'image/png'))).metadata();
  assert.deepEqual([view.width,view.height],[1024,512]);
  assert.deepEqual(image(await project(bytes,'image/png',{role:'detail'})),bytes);
  assert.deepEqual(image(await project(bytes,'image/png',{previewEdge:0})),bytes);
  assert.equal(fingerprint(bytes),id);
  await assert.rejects(project(bytes,'image/png',{signal:AbortSignal.abort()}),{name:'AbortError'});
});

test('a GIF preview contains chronological samples in one image',async()=>{
  const bytes=await sharp(Buffer.concat([Buffer.alloc(96),Buffer.alloc(96,255)]),
    {raw:{width:8,height:8,channels:3,pageHeight:4}}).gif({delay:[100,200]}).toBuffer();
  const preview=await project(bytes,'image/gif');
  assert.equal(preview.samples,2);
  assert.equal(preview.content.filter(b=>b.type==='image').length,1);
  const {data,info}=await sharp(image(preview)).removeAlpha().raw().toBuffer({resolveWithObject:true});
  assert.deepEqual([info.width,info.height],[16,4]);
  assert.equal(data[0],0);
  assert.equal(data[15*3],255);
  assert.match(preview.content[0].text,/拼图/);
});

test('only a bounded single detail region may be cropped, after orientation correction',async()=>{
  const bytes=await sharp({create:{width:400,height:200,channels:3,background:'blue'}})
    .jpeg().withMetadata({orientation:6}).toBuffer();
  const region={x:0.5,y:0,width:0.5,height:0.25};
  const view=await sharp(image(await project(bytes,'image/jpeg',{role:'detail',region}))).metadata();
  assert.deepEqual([view.width,view.height],[100,100]);
  const bad={...region,width:0.9};
  assert.equal(imageRegion.safeParse(bad).success,false);
  await assert.rejects(project(bytes,'image/jpeg',{role:'detail',region:bad}));
  const params={provider:'openai-codex',model:'test',reasoning:'none',maxTokens:400,
    role:'detail',region,imageSha256:'a'.repeat(64),messages:[{role:'user',content:'test'}]};
  const accepts=change=>requestSchema.safeParse({id:'q',method:'complete',params:{...params,...change}}).success;
  assert.ok(accepts({}));
  for (const change of [{region:bad},{role:'vision'},{previewEdge:1024},{imageSha256:[params.imageSha256,'b'.repeat(64)]}])
    assert.equal(accepts(change),false);
  const m={id:'m',groupId:'room',userId:'a',text:'右上角',attachments:[{id:'1',kind:'image'},{id:'2',kind:'image'}]};
  const sources=imageSources([m],[],()=>{});
  const selection=imageSelection.parse({source:1,images:[2],region});
  assert.deepEqual(planImages(sources,selection,[m]).query.region,region);
  assert.equal(planImages(sources,{...selection,images:'all'},[m]).action,'invalid');
});

test('APNG survives preview byte-for-byte even when sharp exposes just a still, and rejects crops',async t=>{
  const {crc32,deflateSync}=await import('node:zlib');
  const {animatedPng}=await import('../../bin/shared/media.js');
  const u32=n=>{const b=Buffer.alloc(4);b.writeUInt32BE(n);return b;};
  const chunk=(name,bytes)=>{
    const data=Buffer.concat([Buffer.from(name),bytes]);
    return Buffer.concat([u32(bytes.length),data,u32(crc32(data))]);
  };
  const dims=Buffer.concat([u32(1200),u32(100)]);
  const control=n=>chunk('fcTL',Buffer.concat([u32(n),dims,Buffer.alloc(8),Buffer.from([0,1,0,5,0,0])]));
  const frame=rgb=>{
    const line=Buffer.concat([Buffer.from([0]),Buffer.alloc(3600,Buffer.from(rgb))]);
    return deflateSync(Buffer.concat(Array(100).fill(line)));
  };
  const bytes=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),
    chunk('IHDR',Buffer.concat([dims,Buffer.from([8,2,0,0,0])])),
    chunk('acTL',Buffer.concat([u32(2),u32(0)])),
    control(0),chunk('IDAT',frame([0,0,255])),control(1),
    chunk('fdAT',Buffer.concat([u32(2),frame([255,0,0])])),chunk('IEND',Buffer.alloc(0))]);
  assert.equal(animatedPng(bytes),true);
  assert.equal((await sharp(bytes).metadata()).width,1200);
  assert.deepEqual(image(await project(bytes,'image/png')),bytes);
  const region={x:0.5,y:0,width:0.5,height:1};
  await assert.rejects(project(bytes,'image/png',{role:'detail',region}),/still image/);
  const {default:http}=await import('../../bin/plugin/content/http-vision/index.js');
  const resolver=http.create({endpoint:'http://127.0.0.1:9090/',tasks:['detail']},{}).detail;
  const fetch=t.mock.method(globalThis,'fetch',async()=>assert.fail('must not send a frame or the original'));
  const file={digest:fingerprint(bytes),read:async()=>bytes};
  await assert.rejects(resolver.inspect([file],{region},new AbortController().signal),/still image/);
  assert.equal(fetch.mock.callCount(),0);
});

test('region pixels are selected on the upright image across all eight EXIF orientations',async()=>{
  const pixels=Buffer.from(Array.from({length:80*40*3},(_,i)=>(i*47+Math.floor(i/97))%256));
  for (let orientation=1;orientation<=8;orientation++) {
    const bytes=await sharp(pixels,{raw:{width:80,height:40,channels:3}}).jpeg().withMetadata({orientation}).toBuffer();
    const upright=await sharp(bytes).autoOrient().png().toBuffer({resolveWithObject:true});
    const {width,height}=upright.info;
    const expected=await sharp(upright.data).extract({left:width/2,top:0,width:width/2,height:height/4}).raw().toBuffer();
    const region={x:0.5,y:0,width:0.5,height:0.25};
    const actual=image(await project(bytes,'image/jpeg',{role:'detail',region}));
    assert.deepEqual(await sharp(actual).raw().toBuffer(),expected,'orientation '+orientation);
  }
});

test('detail keeps the WebP original and a chronological contrast sheet, without altering stills or albums',async()=>{
  const pages=Buffer.alloc(4*4*4*4);
  for (const [i,value] of [255,160,80,0].entries()) {
    // The first column is opaque, the rest transparent.
    for(let y=0;y<4;y++) pages.set([value,value,value,255],(i*4+y)*4*4);
  }
  const bytes=await sharp(pages,{raw:{width:4,height:16,pageHeight:4,channels:4}})
    .webp({lossless:true,delay:[100,100,100,100]}).toBuffer();
  const original=fingerprint(bytes);
  const preview=await project(bytes,'image/webp');
  const detail=await project(bytes,'image/webp',{role:'detail'});
  const images=detail.content.filter(b=>b.type==='image');
  assert.equal(detail.samples,4);
  assert.deepEqual(images.map(b=>b.mimeType),['image/webp','image/png']);
  assert.deepEqual(Buffer.from(images[0].data,'base64'),bytes);
  assert.deepEqual(Buffer.from(images[1].data,'base64'),image(preview));
  assert.match(detail.content.at(-1).text,/时间顺序.*4 帧/);
  const {data,info}=await sharp(image(preview)).removeAlpha().raw().toBuffer({resolveWithObject:true});
  assert.deepEqual([info.width,info.height],[8,8]);
  const pixel=(x,y)=>data[(y*info.width+x)*3];
  assert.deepEqual([pixel(0,0),pixel(4,0),pixel(0,4),pixel(4,4)],[255,160,80,0]);
  assert.deepEqual([pixel(1,0),pixel(5,4)],[128,128]);
  assert.equal(fingerprint(bytes),original);
  const still=await sharp(bytes).webp().toBuffer();
  const single=await project(still,'image/webp',{role:'detail'});
  assert.equal(single.samples,1);
  assert.deepEqual(image(single),still);
  const album=await project(bytes,'image/webp',{role:'detail',files:[bytes,still].map(bytes=>({bytes,mimeType:'image/webp'}))});
  assert.equal(album.content.filter(b=>b.type==='image').length,2);
  await assert.rejects(project(bytes,'image/webp',{role:'detail',region:{x:0,y:0,width:0.1,height:0.1}}));
});

test('crop origins must lie inside the image, and subpixel spans retain the correct pixel',async()=>{
  const pixels=Buffer.from(Array.from({length:4*4*3},(_,i)=>i));
  const bytes=await sharp(pixels,{raw:{width:4,height:4,channels:3}}).png().toBuffer();
  const tiny={x:0.75,y:0.75,width:1e-17,height:1e-17};
  for (const region of [{...tiny,x:1},{...tiny,y:1}]) {
    assert.equal(imageRegion.safeParse(region).success,false);
    await assert.rejects(project(bytes,'image/png',{role:'detail',region}));
  }
  for (const region of [tiny,{...tiny,x:1-Number.EPSILON,y:1-Number.EPSILON}]) {
    const result=await project(bytes,'image/png',{role:'detail',region});
    const {info,data}=await sharp(image(result)).raw().toBuffer({resolveWithObject:true});
    assert.deepEqual([info.width,info.height],[1,1]);
    assert.deepEqual(data,pixels.subarray(-3));
  }
});

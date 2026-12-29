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

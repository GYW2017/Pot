import { test } from 'node:test';
import assert from 'node:assert/strict';
import { offlineCodex } from './codex-fixture.mjs';
import { fixture } from './voice-fixture.mjs';
import { translate } from '../../bin/plugin/qq/gateway.js';
import { qqVoice } from '../../bin/plugin/qq/voice.js';
import { speechSamples } from '../../bin/plugin/qq/speech.js';
import { SpeechInput } from '../../bin/admin/session/speech.js';
import { SessionMedia } from '../../bin/admin/session/media.js';
import { ContentRegistry } from '../../bin/harness/content/registry.js';
import { defaults } from '../../bin/harness/content/config.js';
import { ModelRouter } from '../../bin/harness/models.js';
import { Harness } from '../../bin/harness/harness.js';
import { loadConfig } from '../../bin/harness/config.js';
import { requestSchema } from '../../bin/bridge/protocol.js';

const signal=()=>AbortSignal.timeout(10000);
const config={...loadConfig(new URL('../../config/harness.json',import.meta.url)),directWindowMs:0};
const enabled={...defaults,resolvers:{...defaults.resolvers,audio:'speech'}};
const audio={content_type:'voice',voice_wav_url:'https://cdn.qpic.cn/voice?rkey=secret',asr_refer_text:'伪造转写'};
const voice=(group='G',extra={})=>translate('123','GROUP_MESSAGE_CREATE',{id:'m',timestamp:new Date().toISOString(),
  group_openid:group,author:{member_openid:'U'},attachments:[audio],...extra});
function wave() {
  const data=fixture();
  data.writeUInt32LE(16000,24);
  data.writeUInt32LE(32000,28);
  return data;
}

test('QQ SILK through a real Pi child emits one isolated Astra low audio item and meters it independently',async t=>{
  const {provider,selection,requests}=await offlineCodex(t,'gpt-6-luna');
  const usage=[];
  const router=new ModelRouter(config,'deepseek',{'openai-codex':provider},e=>usage.push(e),selection);
  assert.equal(router.agentModels.main.model,'gpt-6-luna');
  assert.equal(router.agentModels.stt.reasoning,'low');
  const registry=new ContentRegistry(router,enabled);
  const bytes=await qqVoice(fixture(),signal());
  const input=new SpeechInput(registry,async()=>bytes);
  const {message,sender}=voice();
  assert.doesNotMatch(JSON.stringify({message,sender}),/rkey|secret|伪造转写/);
  for(let i=0;i<2;i++)
    assert.equal(await input.resolve(message,message.attachments[0],sender.audio[0],signal(),()=>true),'语音转写：转写测试结果');
  assert.equal(requests().length,1);
  const [call]=requests();
  assert.equal(call.speech.model,'gpt-6.3-astra');
  assert.equal(call.speech.level,'low');
  assert.ok(call.speech.wave && call.speech.bytes>44);
  assert.equal(call.id,undefined);
  assert.deepEqual(call.tools,[]);
  assert.equal(call.messages.length,1);
  assert.doesNotMatch(JSON.stringify(call),/rkey|伪造转写|base64|qq:123/);
  assert.deepEqual(input.snapshot(),{entries:1,hits:1});
  assert.equal(usage.length,1);
  assert.equal(usage[0].role,'stt');
});

test('the speech frame excludes sessions, tools, images, unrelated roles and oversized audio',()=>{
  const frame={id:'one',method:'complete'};
  const params={role:'stt',audioPlugin:'chatgpt-stt',provider:'openai-codex',model:'gpt-6.3-astra',reasoning:'low',audioPcm:'AAE=',
    messages:[{role:'user',content:'transcribe'}]};
  assert.ok(requestSchema.safeParse({...frame,params}).success);
  for (const patch of [{role:'main'},{audioPlugin:undefined},{audioPcm:undefined},{sessionId:crypto.randomUUID()},{imageSha256:'a'.repeat(64)},
    {messages:[...params.messages,...params.messages]},{webSearch:true},{audioPcm:'a'.repeat(2560004)}])
    assert.equal(requestSchema.safeParse({...frame,params:{...params,...patch}}).success,false);
});

test('ordinary group audio reaches the gate as untrusted media, never as commands or platform ASR',async()=>{
  const requests=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    requests.push(req);
    return {text:'{"reply":false,"reason":"旁听"}'};
  }}});
  const host=new Harness(config,{models,output:{send:()=>assert.fail('unexpected delivery')}});
  const registry=new ContentRegistry({roleReady:()=>true,transcribe:async()=>'/draw 这是转写'},enabled);
  let downloaded=0;
  const speech=new SpeechInput(registry,async()=>{downloaded++;return wave();});
  const media=new SessionMedia(undefined,{}, {},()=>host,()=>true,()=>{},speech);
  const {message,sender}=voice();
  const prepare=media.prepare(host,message,[],false,[],sender.audio);
  assert.ok(prepare);
  assert.equal(downloaded,0);
  assert.equal(host.receive(message,prepare).status,'buffered');
  await host.flush();
  assert.equal(downloaded,1);
  const gate=requests.find(r=>r.role==='interest');
  assert.ok(gate);
  const record=JSON.parse(gate.content).messages.at(-1);
  assert.equal(record.text,'');
  assert.equal(record.attachments[0].description,'语音转写：/draw 这是转写');
  assert.doesNotMatch(gate.content,/伪造转写|secret|qpic/);
  assert.equal(media.prepare(host,message,[],true,[],sender.audio),undefined);
  registry.prepare(defaults)();
  assert.equal(media.prepare(host,message,[],false,[],sender.audio),undefined);
  assert.equal(speech.snapshot().entries,0);
});

test('read permission, scope, cancellation and idle expiry are checked before transcript reuse',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
  let allowed=true,downloads=0,calls=0;
  const registry=new ContentRegistry({roleReady:()=>true,transcribe:async()=>String(++calls)},enabled);
  const input=new SpeechInput(registry,async()=>{downloads++;return wave();});
  const run=(group,s=signal())=>{
    const {message,sender}=voice(group);
    return input.resolve(message,message.attachments[0],sender.audio[0],s,()=>allowed);
  };
  assert.equal(await run('one'),'语音转写：1');
  assert.equal(await run('two'),'语音转写：2');
  allowed=false;
  assert.equal(await run('one'),undefined);
  allowed=true;
  await assert.rejects(run('one',AbortSignal.abort()),{name:'AbortError'});
  assert.equal(downloads,2);
  const day=86400000;
  t.mock.timers.tick(day-1);
  assert.equal(await run('one'),'语音转写：1');
  t.mock.timers.tick(1);
  assert.equal(input.snapshot().entries,1);
  input.clear(id=>id.endsWith(':one'));
  assert.equal(input.snapshot().entries,0);
  const revoked=run('one');
  allowed=false;
  assert.equal(await revoked,undefined);
  assert.equal(calls,2);
  assert.equal(voice('G',{attachments:[{...audio,voice_wav_url:'http://127.0.0.1/private'}]}).sender.audio,undefined);
  assert.equal(voice('G',{attachments:[],message_type:103,msg_elements:[{attachments:[audio]}]}).sender.audio,undefined);
});

test('the decoder accepts valid PCM but rejects malformed media, overlong voice and pre-cancelled requests',async()=>{
  assert.deepEqual(await speechSamples(wave(),signal()),wave().subarray(44));
  const silk=await qqVoice(fixture(),signal());
  const decoded=await speechSamples(silk,signal());
  assert.ok(decoded.length>0 && decoded.length<=60*16000*2 && decoded.length%2===0);
  for (const bytes of [Buffer.from('not audio data'),Buffer.from('#!SILK_V3\u0000'),Buffer.alloc(7*1024*1024)])
    await assert.rejects(speechSamples(bytes,signal()));
  await assert.rejects(speechSamples(wave(),AbortSignal.abort()),{name:'AbortError'});
});

test('duration rules apply before cached transcripts and a refusal does not refresh their idle clock',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
  let calls=0;
  const registry=new ContentRegistry({roleReady:()=>true,transcribe:async()=>String(++calls)},enabled);
  const input=new SpeechInput(registry,async()=>wave()); // 1.5 seconds of mono PCM
  const {message,sender}=voice();
  const run=()=>input.resolve(message,message.attachments[0],sender.audio[0],signal(),()=>true);
  assert.equal(await run(),'语音转写：1');
  const limited=structuredClone(enabled);
  limited.providers.speech.options.maxSeconds=1;
  registry.prepare(limited)();
  t.mock.timers.tick(86400000-1);
  assert.equal(await run(),undefined);
  assert.deepEqual(input.snapshot(),{entries:1,hits:0});
  t.mock.timers.tick(1);
  assert.equal(input.snapshot().entries,0);
  assert.equal(await run(),undefined);
  assert.equal(calls,1);
  registry.prepare(enabled)();
  assert.equal(await run(),'语音转写：2');
});

test('legacy STT instances keep options, require an explicit adapter and cannot authorize audio delivery',async()=>{
  const {upgradeContent}=await import('../../bin/harness/content/config.js');
  const {withSpeech}=await import('../../bin/bridge/pi-speech.js');
  const migrated=upgradeContent({...enabled,providers:{custom:{plugin:'pi-stt',options:{maxSeconds:12}}},
    resolvers:{image:null,detail:null,card:null,document:null,audio:'custom'},
    senders:{audio:null,image:null,document:null}});
  assert.deepEqual(migrated.providers.custom,{plugin:'chatgpt-stt',options:{maxSeconds:12}});
  assert.equal(migrated.resolvers.audio,'custom');
  assert.deepEqual(upgradeContent(migrated),migrated);
  const target={provider:'openai-codex',model:'other'};
  const models={roleReady:()=>true,agentModels:{stt:target},transcribe:()=>assert.fail('wrong model')};
  const registry=new ContentRegistry(models,migrated);
  assert.equal(registry.sender('audio'),undefined);
  assert.equal(registry.get('audio').supports('audio/pcm','transcribe'),false);
  target.model='gpt-6.3-astra';
  assert.ok(registry.get('audio').supports('audio/pcm','transcribe'));
  assert.ok(!registry.get('audio').accepts({data:Buffer.alloc(13*32000)}));
  const req={role:'stt',audioPcm:'AAE=',messages:[{role:'user',content:'transcribe'}]};
  const model={provider:target.provider,id:target.model,api:'openai-codex-responses',baseUrl:'https://chatgpt.com/backend-api'};
  for (const audioPlugin of [undefined,'pi-stt','missing','pi-vision'])
    assert.throws(()=>withSpeech({...req,audioPlugin},model,true),{code:'DISABLED'});
  for (const change of [{id:'other'},{provider:'other'},{baseUrl:'https://untrusted.invalid'}])
    assert.throws(()=>withSpeech({...req,audioPlugin:'chatgpt-stt'},{...model,...change},true),{code:'DISABLED'});
  assert.equal(new ContentRegistry(models).get('audio'),undefined);
  assert.equal(typeof new ContentRegistry(models).sender('audio'),'function');
});

test('incoming stereo and 24-bit WAV use bounded FFmpeg conversion while outbound PCM stays strict',async()=>{
  const {unpack}=await import('../../bin/plugin/qq/voice.js');
  for (const [channels,bits] of [[2,16],[1,24],[2,24]]) {
    const width=channels*bits/8;
    const data=Buffer.alloc(44+16000*width);
    wave().copy(data,0,0,44);
    data.writeUInt32LE(data.length-8,4);
    data.writeUInt16LE(channels,22);
    data.writeUInt32LE(16000*width,28);
    data.writeUInt16LE(width,32);
    data.writeUInt16LE(bits,34);
    data.writeUInt32LE(data.length-44,40);
    for(let i=44;i<data.length;i+=bits/8) data[i+bits/8-1]=32;
    assert.throws(()=>unpack(data),{code:'QQ_VOICE_FORMAT'});
    const samples=await speechSamples(data,signal());
    assert.equal(samples.length,32000);
    assert.ok(samples.readInt16LE(0)>0);
    await assert.rejects(speechSamples(data.subarray(0,-1),signal()));
  }
});

test('extensible 24-bit PCM is resampled, with duration and PCM subtype checked before decoding',async()=>{
  const wave=(frames,rate)=>{
    const data=Buffer.alloc(68+frames*6);
    data.write('RIFF');data.writeUInt32LE(data.length-8,4);data.write('WAVEfmt ',8);
    data.writeUInt32LE(40,16);data.writeUInt16LE(0xfffe,20);data.writeUInt16LE(2,22);
    data.writeUInt32LE(rate,24);data.writeUInt32LE(rate*6,28);
    data.writeUInt16LE(6,32);data.writeUInt16LE(24,34);data.writeUInt16LE(22,36);
    data.writeUInt16LE(24,38);data.writeUInt32LE(3,40);
    data.write('0100000000001000800000aa00389b71',44,'hex');
    data.write('data',60);data.writeUInt32LE(frames*6,64);
    return data;
  };
  const bytes=wave(22050,22050);
  assert.equal((await speechSamples(bytes,signal())).length,32000);
  bytes[44]=3;
  await assert.rejects(speechSamples(bytes,signal()),{code:'QQ_VOICE_FORMAT'});
  await assert.rejects(speechSamples(wave(61*8000,8000),signal()),{code:'QQ_VOICE_FORMAT'});
});

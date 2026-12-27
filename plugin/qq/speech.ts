import { spawn } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { maxVoiceBytes } from '../../shared/media.js';
import { untilAborted } from '../../shared/abort.js';
import { silk,pcmWave } from './voice.js';

const limit=60*16000*2;
const invalid=()=>Error('Invalid speech recording.');
async function decodeSilk(bytes:Buffer,signal:AbortSignal) {
  // Give the decoder its own exact backing store. Transferring a slice of the
  // gateway buffer could detach unrelated data retained by the caller.
  const input=Uint8Array.from(silk(bytes));
  const worker=new Worker(new URL('./voice-decoder.js',import.meta.url),{
    workerData:{input,limit},transferList:[input.buffer],execArgv:[],env:{},
    resourceLimits:{maxOldGenerationSizeMb:64,maxYoungGenerationSizeMb:8,stackSizeMb:2},
    stdout:true,stderr:true,
  });
  worker.stdout.resume();worker.stderr.resume();
  try {
    return await untilAborted(signal,()=>new Promise<Buffer>((resolve,reject)=>{
      worker.once('message',data=>data instanceof Uint8Array && data.byteLength<=limit
        ? resolve(Buffer.from(data.buffer,data.byteOffset,data.byteLength)) : reject(invalid()));
      worker.once('exit',()=>reject(invalid()));
      worker.once('error',()=>reject(invalid()));
    }));
  } finally { await worker.terminate(); }
}

// No URLs, paths, playlists or provider environment are passed to the decoder.
async function decodeStream(bytes:Buffer,format:string,signal:AbortSignal) {
  const child=spawn('ffmpeg',['-nostdin','-v','error','-protocol_whitelist','pipe','-threads','1',
    '-f',format,'-i','pipe:0','-map','0:a:0','-t','60.1','-ar','16000','-ac','1','-f','s16le','pipe:1'],
    {env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot},stdio:['pipe','pipe','ignore'],windowsHide:true});
  try {
    return await untilAborted(signal,()=>new Promise<Buffer>((resolve,reject)=>{
      const parts:Buffer[]=[];
      let length=0;
      child.once('error',reject);
      child.once('close',code=>code===0 ? resolve(Buffer.concat(parts)) : reject(invalid()));
      child.stdin.on('error',()=>{});
      child.stdout.on('error',reject);
      child.stdout.on('data',(chunk:Buffer)=>{
        if ((length+=chunk.length)>limit) reject(invalid());
        else parts.push(chunk);
      });
      child.stdin.end(bytes);
    }));
  } finally { if (child.exitCode===null) child.kill('SIGKILL'); }
}

export async function speechSamples(bytes:Buffer,parent:AbortSignal) {
  parent.throwIfAborted();
  if (bytes.length<10 || bytes.length>maxVoiceBytes) throw invalid();
  const signal=AbortSignal.any([parent,AbortSignal.timeout(10000)]);
  const magic=bytes.toString('latin1',0,12);
  let pcm:Buffer;
  if (/^\x02?#!SILK_V3/.test(magic)) pcm=await decodeSilk(bytes,signal);
  else if (magic.startsWith('RIFF')) {
    const wav=pcmWave(bytes);
    pcm=wav.rate===16000 && wav.channels===1 && wav.bits===16
      ? Buffer.from(wav.pcm) : await decodeStream(bytes,'wav',signal);
  } else {
    const format=magic.startsWith('#!AMR')?'amr':magic.startsWith('OggS')?'ogg':
      magic.slice(4,8)==='ftyp'?'mov':magic.startsWith('ID3')?'mp3':
      bytes[0]===0xff && (bytes[1]!&0xf6)===0xf0?'aac':
      bytes[0]===0xff && (bytes[1]!&0xe0)===0xe0?'mp3':undefined;
    if (!format) throw invalid();
    pcm=await decodeStream(bytes,format,signal);
  }
  signal.throwIfAborted();
  if (!pcm.length || pcm.length>limit || pcm.length%2) throw invalid();
  return pcm;
}

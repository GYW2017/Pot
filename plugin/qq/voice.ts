import { Worker } from 'node:worker_threads';
import { BridgeError } from '../../shared/errors.js';
import { maxVoiceBytes } from '../../shared/media.js';

const header = Buffer.from('#!SILK_V3');
const seconds = 60;
const rates = new Set([8000, 12000, 16000, 24000, 32000, 44100, 48000]);
const invalid = () => new BridgeError('QQ_VOICE_FORMAT', 'Invalid voice data.');

// Tencent uses the 0x02 prefix, 20 ms packets and no terminal -1 frame.
export function silk(data: Buffer) {
  const start = data[0] === 2 ? 1 : 0;
  if (!data.subarray(start, start + header.length).equals(header)) throw invalid();
  let offset = start + header.length;
  let frames = 0;
  while (offset < data.length) {
    if (offset + 2 > data.length) throw invalid();
    const length = data.readInt16LE(offset);
    if (length === -1 && offset + 2 === data.length) break;
    if (length <= 0 || length > 1024 || ++frames > seconds * 50) throw invalid();
    offset += length + 2;
    if (offset > data.length) throw invalid();
  }
  if (!frames) throw invalid();
  return start ? data.subarray(0, offset) : Buffer.concat([Buffer.from([2]),data.subarray(0,offset)]);
}

// Validate framing and duration before either the fast path or FFmpeg.
// Only incoming recordings may require channel/bit-depth conversion.
export function pcmWave(data:Buffer) {
  if (data.length < 44 || data.toString('latin1',0,4) !== 'RIFF' ||
      data.toString('latin1',8,12) !== 'WAVE') throw invalid();
  const streaming = data.readUInt32LE(4) === 0xffffffff;
  if (!streaming && data.readUInt32LE(4) !== data.length-8) throw invalid();
  let rate=0,channels=0,bits=0,tag=0;
  let pcm: Buffer | undefined;
  for (let offset = 12; offset < data.length;) {
    if (offset + 8 > data.length) throw invalid();
    const id = data.toString('latin1',offset,offset+4);
    const declared = data.readUInt32LE(offset+4);
    offset += 8;
    // A non-seekable writer cannot patch the terminal PCM length.
    const size = streaming && id === 'data' && declared === 0xffffffff ? data.length - offset : declared;
    if (offset + size + size % 2 > data.length) throw invalid();
    if (id === 'fmt ') {
      if (channels || size<16) throw invalid();
      tag=data.readUInt16LE(offset);
      // WAVE_FORMAT_EXTENSIBLE is common for 24-bit PCM.
      if (tag!==1 && !(tag===0xfffe && size>=40 && data.readUInt16LE(offset+16)===22 &&
          data.toString('hex',offset+24,offset+40)==='0100000000001000800000aa00389b71')) throw invalid();
      channels=data.readUInt16LE(offset+2);
      rate=data.readUInt32LE(offset+4);
      bits=data.readUInt16LE(offset+14);
      if (![1,2].includes(channels) || ![8,16,24,32].includes(bits) ||
          data.readUInt16LE(offset+12)!==channels*bits/8) throw invalid();
    }
    if (id === 'data') {
      if (pcm) throw invalid();
      pcm = data.subarray(offset,offset+size);
    }
    offset += size + size % 2;
  }
  const frameBytes=channels*bits/8;
  if (rate<8000 || rate>192000 || !pcm?.length || pcm.length%frameBytes || pcm.length>rate*seconds*frameBytes) throw invalid();
  return {pcm,rate,channels,bits,tag};
}

export function unpack(data:Buffer) {
  const {pcm,rate,channels,bits,tag}=pcmWave(data);
  if (tag!==1 || channels!==1 || bits!==16 || !rates.has(rate)) throw invalid();
  return {pcm:Uint8Array.from(pcm),rate};
}

export async function qqVoice(data: Buffer, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!Buffer.isBuffer(data) || data.length > maxVoiceBytes) throw invalid();
  if (data[0] === 2 || data[0] === 35) return silk(data);
  const input = unpack(data);
  const worker = new Worker(new URL('./voice-encoder.js',import.meta.url),{
    workerData: input, transferList:[input.pcm.buffer], execArgv:[], env:{},
  });
  const deadline = AbortSignal.any([signal,AbortSignal.timeout(10000)]);
  let stop: () => void;
  try {
    const result = await new Promise<Buffer>((resolve,reject) => {
      stop = () => reject(deadline.reason);
      deadline.addEventListener('abort',stop,{once:true});
      worker.once('message',bytes => resolve(Buffer.from(bytes)));
      worker.once('error',reject);
      worker.once('exit',() => reject(invalid()));
    });
    return silk(result);
  } catch {
    signal.throwIfAborted();
    throw invalid();
  } finally {
    deadline.removeEventListener('abort',stop!);
    await worker.terminate();
  }
}

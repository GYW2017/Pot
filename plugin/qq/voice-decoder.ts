import { parentPort,workerData } from 'node:worker_threads';
import { decode } from 'silk-wasm';

try {
  const {input,limit}=workerData;
  if (!(input instanceof Uint8Array) || !Number.isSafeInteger(limit) || limit<=0) throw Error();
  const {data}=await decode(input,16000);
  if (!(data instanceof Uint8Array) || !data.byteLength || data.byteLength>limit || data.byteLength%2) throw Error();
  const output=Uint8Array.from(data);
  parentPort!.postMessage(output,[output.buffer]);
} catch {
  parentPort!.postMessage(null);
}

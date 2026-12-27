import { parentPort,workerData } from 'node:worker_threads';
import { decode } from 'silk-wasm';

const {data}=await decode(workerData,16000);
parentPort!.postMessage(data);

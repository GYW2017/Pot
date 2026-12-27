import type { Model } from '@earendil-works/pi-ai';
import { drawingAdapters } from '../plugin/providers/drawing-catalog.js';
import { BridgeError,piTargetFor,type DrawParams } from './protocol.js';
import type { Runtime } from './provider-plugin.js';

export function drawingAdapter(model:Model<string>) {
  return drawingAdapters.find(adapter=>adapter.supports(model));
}

export async function drawImage(pi:Runtime,dir:string,request:DrawParams,signal:AbortSignal) {
  const target=piTargetFor(pi.selection,'draw');
  const model=pi.runtime.getModel(target.provider,target.model);
  const adapter=model && drawingAdapter(model);
  if (!adapter || !target.ready || !target.imageGeneration || target.model!==request.model)
    throw new BridgeError('DRAW_DISABLED','Pi drawing unavailable.');
  return adapter.draw(pi,dir,request,signal);
}

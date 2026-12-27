import { contentOf, type MediaSegment } from '../../shared/content.js';
import type { AssetRef, Message } from '../../shared/channel.js';
import type { Prepare } from '../../harness/ports.js';

type ContentResolver = (message:Message, asset:AssetRef, signal:AbortSignal)=>Promise<void>;

// Each consumer opts into the kinds it needs. No work is started until
// the scheduler calls the loader with the admitted, still-live Message.
export function prepareContent(
  resolvers:Partial<Record<MediaSegment['type'], ContentResolver>>,
): Prepare {
  return async (message,signal)=>{
    signal.throwIfAborted();
    for (const part of contentOf(message)) {
      if (!('asset' in part) || part.asset.unavailable) continue;
      const resolve=resolvers[part.type];
      if (!resolve) continue;
      signal.throwIfAborted();
      if (!message.attachments.includes(part.asset)) continue;
      await resolve(message,part.asset,signal);
      signal.throwIfAborted();
    }
  };
}

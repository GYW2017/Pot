import { BridgeError } from '../../shared/errors.js';
import { channelFor,type Reply,type Segment } from '../../shared/channel.js';
import { validDocument } from '../../shared/documents.js';
import type { ContentRegistry } from './registry.js';
import type { Senders } from './plugin.js';

// Encoders see only the selected payload. Destinations, references, identity,
// permissions, credentials and the actual post stay with the transport.
export async function prepareDelivery(registry:ContentRegistry,reply:Reply,signal:AbortSignal,check:()=>void) {
  const parts:Segment[]=[];
  const retryImage=registry.retryImage;
  const selected=new Map<keyof Senders,unknown>();
  const guard=()=>{
    signal.throwIfAborted();
    check();
    if (selected.has('image') && retryImage!==registry.retryImage)
      throw new BridgeError('QQ_DENIED','Image compatibility encoder changed.');
    for (const [kind,encoder] of selected) if (!encoder || registry.sender(kind)!==encoder)
      throw new BridgeError('QQ_DENIED','Outgoing media disabled or changed.');
  };
  for (const segment of reply.segments) {
    if (segment.type!=='voice' && segment.type!=='image' && segment.type!=='document') {
      parts.push(segment);
      continue;
    }
    const kind=segment.type==='voice'?'audio':segment.type;
    const encode=registry.sender(kind);
    if (!encode || (kind==='audio' && !channelFor(reply.groupId).voice))
      throw new BridgeError('QQ_DENIED','No outgoing media encoder.');
    selected.set(kind,encode);
    guard();
    if (segment.type==='document' && !validDocument(segment)) throw new BridgeError('DOCUMENT_UPLOAD','Invalid document.');
    const data=await encode(segment.data,signal);
    guard();
    if (!Buffer.isBuffer(data) || !data.length) throw new BridgeError('QQ_MEDIA','Empty outgoing media.');
    parts.push({...segment,data});
  }
  return {reply:{...reply,segments:parts,preparedMedia:{retryImage:selected.has('image') ? retryImage : undefined}},guard};
}

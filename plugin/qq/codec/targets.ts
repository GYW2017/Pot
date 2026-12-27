import type { Message, Reply, SenderInfo } from '../../../shared/channel.js';
import { BridgeError } from '../../../shared/errors.js';

// Only authenticated incoming envelopes create these short-lived bindings.
// No member ID, reference token or cross-room lookup is given to the model.
type Binding={until:number;sender:string;mentioned?:string;reference?:string};
export class ReplyTargets {
  private readonly events=new Map<string,Binding>();

  observe(message:Message, sender:SenderInfo) {
    const key=JSON.stringify([message.groupId,message.id]);
    const current=this.events.get(key);
    if (current && current.until>Date.now()) return;
    this.events.set(key,{
      until:Date.now()+3600000,sender:message.userId,
      mentioned:message.mentionTarget ? sender.targets?.[0] : undefined,
      reference:sender.replyIndex,
    });
    if (this.events.size>2048) this.events.delete(this.events.keys().next().value!);
  }

  forReply(reply:Reply) {
    const key=JSON.stringify([reply.groupId,reply.replyToId]);
    const found=this.events.get(key);
    const entry=!reply.proactive && found && found.until>Date.now() ? found : undefined;
    const reference=reply.proactive || reply.sequence===2 ? undefined :
      reply.reference ?? (reply.groupId.includes(':friend:') ? entry?.reference : undefined);
    return {
      reference:reference && /^[\w+/=-]{1,512}$/.test(reference) ? reference : undefined,
      member:(target:'sender'|'mentioned')=>{
        const id=entry?.[target];
        if (!id || !/^[a-zA-Z0-9_-]{1,80}$/.test(id) || id==='all' || reply.proactive ||
            !reply.groupId.includes(':group:') || !reply.sourceIds?.includes(reply.replyToId))
          throw new BridgeError('QQ_DENIED','Unknown mention target.');
        return id;
      },
    };
  }

  clear() { this.events.clear(); }
}

import { channelFor, maxQuoteDepth } from '../../shared/channel.js';
import { sourceKey } from '../../shared/storage.js';
import { quoteSource, type ArchivedQuote, type QuoteExcerpt } from '../quote-context.js';
import { boundedText } from '../gate-summary.js';
import { randomUUID } from 'node:crypto';
import { messageSchema, type Message, type Delivery, type AssetRef } from '../contracts.js';
import { redactConversation } from '../commands.js';
import { GateHistory } from '../gate-history.js';
import { MessageLinks, shortId } from '../message-links.js';
import { InMemoryMessages } from '../services.js';
import type { HarnessPorts } from '../ports.js';

type Storage = Pick<
  HarnessPorts,
  'messages' | 'gateHistories' | 'mainHistories' | 'openHistory'
>;

// Automatic reconnects can reuse histories created by an earlier Harness.
let arrival = 0;

export class Conversations {
  readonly messages;
  readonly main;
  readonly gates;
  private readonly order = new WeakMap<Message, number>();

  constructor(
    private readonly botId: string,
    private readonly storage: Storage,
  ) {
    this.messages = storage.messages ?? new InMemoryMessages();
    this.main = storage.mainHistories ?? new Map<string, GateHistory>();
    this.gates = storage.gateHistories ?? new Map<string, GateHistory>();
  }

  append(message: Message) {
    redactConversation(message);
    if (!this.messages.append(message)) return false;
    this.order.set(message, ++arrival);
    const { groupId } = message;
    if (channelFor(groupId).scopeKind!=='private') {
      let history = this.gates.get(groupId);
      if (!history) {
        history = this.storage.openHistory?.(groupId, 'interest') ?? new GateHistory();
        this.gates.set(groupId, history);
      }
      history.append(message);
    }
    return true;
  }

  position(message: Message) {
    return this.order.get(message)!;
  }

  // Private chats have no archive or gate timeline. Resolve only earlier
  // messages still in this conversation, without copying attachment handles.
  privateQuote(trigger:Message):ArchivedQuote|undefined {
    if (channelFor(trigger.groupId).scopeKind!=='private') return;
    const chain:QuoteExcerpt[]=[];
    let current=trigger;
    while (current.replyToId && chain.length<maxQuoteDepth) {
      const parent=this.messages.get(trigger.groupId,current.replyToId);
      if (!parent || !(this.position(parent)<this.position(current))) break;
      const text=boundedText(parent.text,chain.length ? 192 : 768);
      chain.push({[quoteSource]:sourceKey(trigger.groupId,parent.id),text,self:parent.isSelf,sameSender:parent.userId===trigger.userId,
        clipped:!!parent.clipped || text!==parent.text,
        media:parent.attachments.filter(a=>!a.quoted).slice(0,4).map(a=>a.kind.split('/')[0]!)});
      current=parent;
    }
    const [direct,...parents]=chain;
    if (direct) return {...direct,images:[],...(parents.length && {parents})};
  }

  recent(last: Message, triggers: Message[], limit: number) {
    if (!limit) return [];
    const ids = new Set(triggers.map((m) => m.id));
    return this.messages
      .recent(last.groupId, last.id, limit + triggers.length)
      .filter((m) => !ids.has(m.id))
      .slice(-limit);
  }

  mainFor(groupId: string) {
    let history = this.main.get(groupId);
    if (!history) {
      history = this.storage.openHistory?.(groupId, 'main') ?? new GateHistory('main');
      this.main.set(groupId, history);
    }
    return history;
  }

  admit(last: Message, triggers: Message[]) {
    const history = this.mainFor(last.groupId);
    history.admit(triggers, this.position(last));
    return history;
  }

  refresh(message: Message) {
    redactConversation(message);
    this.gates.get(message.groupId)?.refresh(message);
    this.main.get(message.groupId)?.refresh(message);
  }

  // Do not recreate a forgotten conversation when an old receipt arrives.
  delivered(
    groupId: string,
    history: GateHistory,
    receipt: Delivery | void,
    text: string,
    replyToId?: string,
    attachments?: AssetRef[],
  ) {
    if (receipt?.modelHidden || this.main.get(groupId) !== history) return;
    const message = messageSchema.parse({
      groupId,
      id: receipt?.id ?? 'sent-' + randomUUID(),
      userId: this.botId,
      isSelf: true,
      replyToId,
      text,
      attachments,
    });
    // Record at delivery time. The same object lets late image descriptions
    // refresh every timeline without treating the reply as a new trigger.
    if (!this.append(message)) return;
    history.append(message);
    return message;
  }

  purgeHistory(groupId:string,keys:ReadonlySet<string>) {
    const histories=[
      this.gates.get(groupId) ?? this.storage.openHistory?.(groupId,'interest'),
      this.main.get(groupId) ?? this.storage.openHistory?.(groupId,'main'),
    ];
    const links=new MessageLinks();
    const roots=new Map<string,string>();
    for (const history of histories) {
      history?.collectLinks(links);
      history?.collectHidden(groupId,keys,roots);
    }
    const ids=new Set([...keys].map(key=>roots.get(key)??'#'+Buffer.from(key,'hex').toString('base64url').slice(0,12)));
    // A surviving grandchild can be present in the ring even when its
    // only link to the root lives in a previously saved model timeline.
    const removed=this.messages.withdrawLinked?.(groupId,ids,links)??[];
    const related=links.descendants(ids);
    let affected=removed.length>0;
    for (const history of histories) {
      if (history?.withdrawLinked(ids,related)) affected=true;
    }
    return {affected,removed};
  }

  withdraw(groupId:string,messageId:string,replayed=false) {
    const original=this.messages.get(groupId,messageId);
    const position=original && this.order.get(original);
    const histories=[
      this.gates.get(groupId) ?? this.storage.openHistory?.(groupId,'interest'),
      this.main.get(groupId) ?? this.storage.openHistory?.(groupId,'main'),
    ];
    const links=new MessageLinks();
    for (const history of histories) history?.collectLinks(links);
    const ids=new Set([messageId,...(this.messages.withdraw?.(groupId,messageId,links) ?? [])]);
    const related=links.descendants(Array.from(ids,id=>shortId(id,groupId)));
    let affected=!!original || ids.size>1;
    for (const history of histories) {
      if (!history) continue;
      // Main does not admit every live gate message. A known skipped turn
      // cannot be in its compacted prefix. Still redact any quoted children.
      const absent=replayed || (original && position!==undefined && !history.contains(original));
      const roots=absent ? new Set<string>() : new Set([shortId(messageId,groupId)]);
      if (history.withdrawLinked(roots,related)) affected=true;
    }
    // Earlier turns could not have seen a later message. If a source
    // has already left the ring buffer, conservatively discard stale work.
    const mayContain=(trigger:string)=>{
      if (!affected) return false;
      const message=this.messages.get(groupId,trigger);
      const at=message && this.order.get(message);
      return !at || !position || at>=position;
    };
    return {ids,mayContain};
  }

  forget(groupId: string) {
    this.gates.delete(groupId);
    this.main.delete(groupId);
    this.messages.forget?.(groupId);
  }
}

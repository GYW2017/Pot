import { z } from 'zod';
import type { IncomingSegment } from '../../../shared/channel.js';
import { cardLink, legacyCard } from './cards.js';
import type { Element } from './schema.js';

type BodyType = Exclude<IncomingSegment,{assetId:string}>['type'];
interface Body {
  type: BodyType;
  text: string;
  // Only a message body can carry a textual transcript. Structured
  // metadata must not be reinterpreted as another user's commands.
  composite?: boolean;
}
type MessageParser = (item:Element, text:string) => Body;

const card:MessageParser = (item,text) => {
  const url=cardLink(item.ark_data) ?? cardLink(item.ark) ?? legacyCard(text);
  return {type:'card', text:url ?? '〔卡片不支持解析〕'};
};

const normal:MessageParser = (item,text) => {
  if (item.ark_data!=null || item.ark!=null) {
    // Ordinary envelopes can also carry independent media and a caption.
    // Keep the caption for display, never as a command source.
    const label=card(item,text).text;
    const caption=/^(?:\{|\[卡片消息\])/.test(text) ? '' : text;
    return {type:'card',composite:true,
      text:caption.includes(label) ? caption : [caption,label].filter(Boolean).join(' ')};
  }
  const url=!item.attachments?.length && !item.msg_elements?.length && legacyCard(text);
  return url ? {type:'card',text:url} : {type:'text',text,composite:true};
};

const parallel:MessageParser = (_,text) => ({type:'parallel',text,composite:true});
const forward:MessageParser = (_,text) => ({type:'forward',text,composite:true});
const quote:MessageParser = (_,text) => ({type:'quote',text,composite:true});

const participant=z.object({is_you:z.boolean().optional()}).optional();
const nudgeData=z.object({from:participant,to:participant});
const nudge:MessageParser = (item) => {
  const data=nudgeData.safeParse(item.nudge).data;
  const text=data?.to?.is_you ? '有人戳了戳你' : data?.from?.is_you ? '你戳了戳对方' : '戳一戳';
  return {type:'nudge',text:'〔'+text+'〕'};
};

const unknown:MessageParser = () => ({type:'unknown',text:'〔未知消息不支持解析〕'});
const registry = new Map<number, MessageParser>([
  [0,normal], [3,card], [101,parallel], [102,forward], [103,quote], [104,nudge],
]);

export function parseBody(item:Element) {
  const parse=registry.get(item.message_type ?? 0) ?? unknown;
  return parse(item,item.content?.trim() ?? '');
}

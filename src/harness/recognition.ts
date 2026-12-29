import { containsCredentials, redactCredentials } from '../shared/sensitive-text.js';
import { BridgeError } from '../shared/errors.js';
import { z } from 'zod';
import { createHash, randomUUID } from 'node:crypto';

export type MediaKind = 'image' | 'audio';
export const recognitionScope = (id: string) => createHash('sha256').update(id).digest('hex').slice(0,12);

// v2 captions can nominate candidates. A nomination, including one
// restored from disk, never authorizes publication to the sticker library.
export function recognitionVersion() { return 'original/v2'; }

const label=(max:number)=>z.string().trim().min(1).max(max)
  .refine(value=>!/[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(value));
export const stickerDecision=z.strictObject({
  reusable:z.literal(true),mood:label(24).refine(value=>!/^(?:无|未知|不明|不确定|无情绪|none|null|unknown)$/iu.test(value)),
  scene:label(80).refine(value=>value.length>=4 &&
    !/(?:无明确|无法判断|不确定|不适用|没有具体|不清楚)/u.test(value) &&
    !/^(?:日常聊天|群聊互动|聊天接梗|任何场景|一般聊天|普通聊天|各种场景|none|null|unknown)$/iu.test(value)),
}).refine(value=>value.mood!==value.scene);
export type StickerDecision=z.infer<typeof stickerDecision>;
export interface Recognition {summary:string;sticker?:StickerDecision}

// This is deliberately a separate contract from the low-cost caption.
// A missing transcription must not be confused with a confirmed text-free image.
const specific=(min:number,max:number)=>label(max).refine(value=>value.length>=min &&
  !/看不清|无法(?:确认|辨认|识别|判断)|难以辨认|不确定|内容不明|字迹模糊|^(?:未知|不明|unknown|none|null)$/iu.test(value));
export const stickerReview=z.discriminatedUnion('suitable',[
  z.object({suitable:z.literal(false)}),
  z.strictObject({
    subject:specific(1,32).refine(value=>!/^(?:主体|表情包|梗图|图片|反应图|不明物体|图中人物|某个角色|图像|具体主体)$/u.test(value)),
    visual:specific(8,140),
    motion:specific(4,72).optional(),
    lettering:specific(1,80).nullable(),
    meaning:specific(4,80),
    clear:z.literal(true),
    standalone:z.literal(true),
    safe:z.literal(true),
    suitable:z.literal(true),
    sticker:stickerDecision,
  }),
]).refine(row=>!row.suitable || (row.visual!==row.subject && row.visual!==row.meaning && row.visual!==row.sticker.scene &&
  row.meaning!==row.sticker.mood && row.meaning!==row.sticker.scene &&
  !/疑似|似乎|大概|看不出|不太清楚|模糊不清|可能是|好像是|无法辨别/u.test(
    [row.subject,row.visual,row.meaning,row.motion].join(' ')) &&
  !containsCredentials([row.subject,row.visual,row.motion,row.lettering,row.meaning,row.sticker.mood,row.sticker.scene].join(' '))));
export type StickerReview=z.infer<typeof stickerReview>;

// Legacy plain text is a valid caption but never a collection decision.
export function parseRecognition(raw:string):Recognition {
  const clean=(s:string)=>redactCredentials(s).trim().replace(/\s+/g,' ').slice(0,480);
  const text=raw.trim();
  const start=text.indexOf('{'),end=text.lastIndexOf('}');
  if (start<0 && text && !/^(?:\x60{3}|\[)|"(?:summary|sticker)"\s*:/iu.test(text))
    return {summary:clean(text)};
  // Allow framing prose around a single object. Do not repair truncated
  // fields or fish a nested sticker out of a malformed outer response.
  if (start>=0 && end>start && !text.startsWith('[')) {
    let value;
    try {value=JSON.parse(text.slice(start,end+1));} catch { /* retry below */ }
    if (typeof value?.summary==='string' && value.summary.trim()) {
      const parsed=stickerDecision.safeParse(value.sticker);
      return {summary:clean(value.summary),...(parsed.success && !containsCredentials(raw) && {sticker:parsed.data})};
    }
  }
  throw new BridgeError('INVALID_MODEL_OUTPUT','Invalid image recognition result.');
}

// A long-lived recognition-only context. Conversations share a fixed prompt but never
// their messages. Look up earlier observations by content, not by replaying prior media.
export class RecognitionContext {
  constructor(readonly cacheSessionId: string = randomUUID()) {}
  private readonly observations = new Map<string, string>();

  recall(kind: MediaKind, digest: string) {
    return this.observations.get(kind + ':' + digest);
  }

  remember(kind: MediaKind, digest: string, summary: string) {
    this.observations.set(kind + ':' + digest, summary);
  }

  forget(kind: MediaKind, digest: string) {
    this.observations.delete(kind + ':' + digest);
  }

  stats() { return { records:this.observations.size }; }
}

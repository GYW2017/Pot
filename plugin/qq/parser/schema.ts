import { z } from 'zod';
import { safeText } from '../transcript.js';

export const openid = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
export const attachment = z.object({
  filename:z.string().max(512).optional().catch(undefined),
  file_name:z.string().max(512).optional().catch(undefined),
  voice_wav_url:z.string().max(8192).optional().catch(undefined),
  content_type: z.string().optional(), url: z.string().max(8192).optional().catch(undefined),
  size: z.int().nonnegative().optional().catch(undefined),
});
export const element = z.object({
  ark:z.unknown().optional(),
  msg_idx:z.string().optional().catch(undefined),
  content:z.string().optional().catch(undefined), message_type: z.int().optional().catch(-1),
  attachments: z.array(z.unknown()).nullish(),
  ark_data: z.unknown().optional(),
  nudge: z.unknown().optional(),
  msg_elements: z.array(z.unknown()).nullish(),
  author:z.object({
    member_openid:openid.optional(),user_openid:openid.optional(),bot:z.boolean().optional(),
  }).optional(),
});
export const displayName = z.string().transform(text => safeText(text.replace(/[\p{Cc}\p{Cf}]/gu,' ').trim()))
  .pipe(z.string().min(1).max(96)).optional().catch(undefined);
export const incoming = element.extend({
  id: z.string().min(1).max(512), timestamp: z.string(),
  group_openid: openid.optional(), content: z.string().default('').catch(''),
  author: element.shape.author.unwrap().extend({
    member_openid: openid.optional(), user_openid: openid.optional(), bot: z.boolean().optional(),
    username: displayName, member_nickname: displayName,
    member_role: z.enum(['owner','admin','member']).optional().catch(undefined),
    avatar: z.string().transform(value => !!value.trim()).optional().catch(undefined),
  }),
  message_scene:z.object({ext:z.array(z.string()).optional()}).optional().catch(undefined),
  mentions:z.array(z.object({
    is_you:z.boolean().optional(), member_openid:openid.optional().catch(undefined),
    scope:z.string().optional(), bot:z.boolean().optional(),
  })).optional(),
});

export type Element = z.infer<typeof element>;
export type Attachment = z.infer<typeof attachment>;

import { z } from 'zod';
import { shareTarget } from '../../../shared/urls.js';

const link=z.string().max(2048).optional().catch(undefined);
const card=z.object({
  fields:z.object({jump_url:link}).optional(),
  kv:z.array(z.object({key:z.string(),value:link})).max(64).optional(),
  meta:z.object({
    detail_1:z.object({qqdocurl:link}).optional(),
    news:z.object({jumpUrl:link}).optional(),
  }).optional(),
});

// Never copy a template, prompt, contact, coordinates, preview or signed
// address into chat. Only parse_share_card can request a public destination.
export function cardLink(value:unknown) {
  const data=card.safeParse(value).data;
  if (!data) return;
  const targets=[data.fields?.jump_url,data.meta?.detail_1?.qqdocurl,data.meta?.news?.jumpUrl,
    ...(data.kv ?? []).filter(k=>k.key==='#LINK#').map(k=>k.value)];
  for (const raw of targets) {
    const target=raw && shareTarget(raw);
    if (target) return target.url;
  }
}

export function legacyCard(text:string) {
  if (text.length>32768 || !text.startsWith('{')) return;
  try { return cardLink(JSON.parse(text)); } catch { return; }
}

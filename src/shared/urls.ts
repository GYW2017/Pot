import { publicPage } from './web-contract.js';

export const biliHosts=['www.bilibili.com','m.bilibili.com','bilibili.com'];
export const xHosts=['x.com','www.x.com','twitter.com','www.twitter.com','mobile.twitter.com'];
export const allowedBili=['b23.tv',...biliHosts];

export function shareTarget(raw:string) {
  // Only fixed share paths are reconstructed below. Do not weaken publicPage
  // for arbitrary URLs or pass any signatures to the network.
  if (raw.length>2048 || /[\s\\\p{Cc}\p{Cf}]/u.test(raw)) return;
  const clean=raw.replace(/([?&])(?:share_token|auth_key)=[^&#]*/gi,'$1');
  const href=publicPage.safeParse(clean).data;
  if (!href) return;
  const u=new URL(href);
  if (u.port) return;
  const {hostname,pathname:path}=u;
  if (hostname==='b23.tv' && /^\/[\w-]{1,80}\/?$/.test(path))
    return {kind:'short' as const,url:'https://b23.tv'+path};
  const rawId=/^\/video\/(BV[A-Za-z0-9]{10}|av\d{1,18})\/?$/i.exec(path)?.[1];
  const id=rawId?.replace(/^bv/i,'BV').replace(/^av/i,'av');
  if (id && biliHosts.includes(hostname))
    return {kind:'video' as const,id,url:'https://www.bilibili.com/video/'+id};
  const status=/^\/([\w]{1,32}|i\/web)\/status\/(\d{1,23})(?:\/(?:photo|video)\/\d+)?\/?$/i.exec(path);
  if (status && xHosts.includes(hostname))
    return {kind:'post' as const,id:status[2]!,url:'https://x.com/'+status[1]+'/status/'+status[2]};
}

export function pagesIn(text: string) {
  return (text.match(/https?:\/\/[^\s<>"'，。！？、；）】》]+/giu) ?? []).map((raw) =>
    raw.replace(/[.,;!?)\]]+$/u, ''),
  );
}

export function includesPage(text: string, url: string) {
  const target = publicPage.safeParse(url).data;
  return !!target && pagesIn(text).some((raw) => publicPage.safeParse(raw).data === target);
}

// Discard tracking data before display, storage and model selection. Preserve
// ordinary prose and URLs that are outside the supported share families.
export function cleanShareLinks(text:string) {
  if (!/(?:share_token|auth_key)=/i.test(text)) return text;
  return text.replace(/https?:\/\/[^\s<>"'，。！？、；）】》]+/giu,raw=>{
    const target=shareTarget(raw);
    return target?.url ?? raw.replace(/([?&](?:share_token|auth_key)=)[^&#]*/gi,'$1[redacted]');
  });
}

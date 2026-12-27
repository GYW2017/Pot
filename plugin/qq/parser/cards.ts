import { ParsedCard, type CardValue, type CardFields } from '../../../shared/cards.js';
import { maskMentions, redactCredentials } from '../../../shared/sensitive-text.js';
import { shareTarget } from '../../../shared/urls.js';
import { publicPage } from '../../../shared/web-contract.js';
import { safeText } from '../transcript.js';

const privateField=/(?:token|cookie|secret|password|authorization|signature|openid|uin|nickname|avatar|address|location|latitude|longitude|^(?:lat|lon|lng|qq|phone|email|uid|user_id|coordinates|tel)$)/i;
const object=(value:unknown):value is Record<string,unknown> =>
  !!value && typeof value==='object' && !Array.isArray(value);

// Preserve all JSON shapes for local classifiers, including legacy kv/obj
// arrays and unknown future fields. Never execute templates or follow URLs.
export function parseCard(value:unknown, format:ParsedCard['format']) {
  if (typeof value==='string' && value.length<=32768 && value.trimStart().startsWith('{')) {
    try { value=JSON.parse(value); } catch { return; }
  }
  if (!object(value)) return;
  const sensitive=value.ark_type==='contact_card'||value.ark_type==='map';
  let left=256, chars=16384, clipped=false;
  const hide='〔已隐藏〕';
  function copy(raw:unknown,depth:number,masked:boolean):CardValue {
    if (depth>8 || --left<0) { clipped=true; return null; }
    if (Array.isArray(raw)) {
      const array:CardValue[]=[];
      for (const part of raw) {
        if (left<=0) {clipped=true;break;}
        array.push(copy(part,depth+1,masked));
      }
      return Object.freeze(array);
    }
    if (object(raw)) {
      const fields:Record<string,CardValue>=Object.create(null);
      const secretPair=typeof raw.key==='string' && privateField.test(raw.key);
      for (const key of Object.keys(raw)) {
        if (left<=0) {clipped=true;break;}
        if (key.length>128 || ['__proto__','constructor','prototype'].includes(key)) {clipped=true;continue;}
        fields[key]=copy(raw[key],depth+1,masked || privateField.test(key) ||
          (secretPair && key!=='key') || (sensitive && !['ark_type','ark_name'].includes(key)));
      }
      return Object.freeze(fields);
    }
    if (masked) return hide;
    if (typeof raw==='boolean' || (typeof raw==='number' && Number.isFinite(raw))) return raw;
    if (typeof raw!=='string') return null;
    if (raw.length>2048 || raw.length>chars) {clipped=true;return null;}
    chars-=raw.length;
    if (/^(?!https?:)[a-z][a-z\d+.-]*:(?:\/\/|[^ ]+;base64)|^(?:javascript:|data:|file:|base64:)/i.test(raw)) return hide;
    if (/^(?:https?:)?\/\//i.test(raw)) return shareTarget(raw)?.url ?? publicPage.safeParse(raw).data ?? hide;
    return maskMentions(redactCredentials(safeText(raw)));
  }
  const data=copy(value,0,false);
  if (!data || typeof data!=='object' || Array.isArray(data)) return;
  return new ParsedCard(format,data as CardFields,clipped);
}

export function legacyCard(text:string,withPreview=false) {
  if (text.length>32768 || !text.startsWith('{')) return;
  try {
    const value=JSON.parse(text);
    if (object(value) && (value.ark_data || value.ark))
      return parseCard(value.ark_data ?? value.ark,'legacy');
    // Some QQ clients serialize only the platform prompt alongside ark_data.
    if (object(value) && withPreview && typeof value.prompt==='string' && Object.keys(value).length===1)
      return parseCard(value,'legacy');
    if (object(value) && (value.ark_type || Array.isArray(value.kv) ||
        object(value.meta) && (value.meta.detail_1 || value.meta.news) || value.app && value.view))
      return parseCard(value,'legacy');
  } catch { /* A brace can also start ordinary user text. */ }
}

// Current public-link tool policy is separate from structure parsing.
export function cardLink(card:ParsedCard|undefined) {
  if (!card) return;
  const {meta,kv}=card.data;
  const detail=object(meta) && meta.detail_1;
  const news=object(meta) && meta.news;
  const links:unknown[]=[card.fields?.jump_url,object(detail) && detail.qqdocurl,object(news) && news.jumpUrl];
  if (Array.isArray(kv)) for (const item of kv)
    if (object(item) && item.key==='#LINK#') links.push(item.value);
  for (const link of links) {
    const target=typeof link==='string' && shareTarget(link);
    if (target) return target.url;
  }
}

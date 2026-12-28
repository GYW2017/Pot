// The protected receipt is capped at 32 KiB including its IV and tag.
// Fit the outbound text once, before review, persistence or transmission.
export const maxSealedResultBytes=32*1024;
export const maxResultBytes=maxSealedResultBytes-12-16;
const marker='\n…（结果过长，已截短）';

export function fitTaskResult(text:string) {
  const value=text.replace(/[\uD800-\uDFFF]/gu,'\uFFFD');
  if (Buffer.byteLength(value)<=maxResultBytes) return value;
  let remaining=maxResultBytes-Buffer.byteLength(marker);
  let end=0;
  for (const char of value) {
    remaining-=Buffer.byteLength(char);
    if (remaining<0) break;
    end+=char.length;
  }
  return value.slice(0,end)+marker;
}

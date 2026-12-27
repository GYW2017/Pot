export function imageUrl(input: string) {
  if (!input || input.length > 8192) throw new Error('IMAGE_URL');
  const url = new URL(input.startsWith('//') ? 'https:' + input : input);
  const allowed = ['qq.com', 'qq.com.cn', 'qpic.cn', 'qlogo.cn'].some(suffix => url.hostname.endsWith('.' + suffix));
  if (!allowed || url.protocol !== 'https:' || url.port || url.username || url.password || url.hash) {
    throw new Error('IMAGE_URL');
  }
  return url;
}

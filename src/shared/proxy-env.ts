// Keep proxy selection consistent without installing a process-wide dispatcher
// in the bot. Only the isolated Pi process supplies its own settings fallback.
export function proxyEnvironment(env:NodeJS.ProcessEnv,configured?:string) {
  const fallback=configured?.trim() || env.all_proxy || env.ALL_PROXY;
  const normalize=(value?:string)=>value?.replace(/^socks5h:/i,'socks5:');
  const httpProxy=normalize(env.http_proxy ?? env.HTTP_PROXY ?? fallback);
  const httpsProxy=normalize(env.https_proxy ?? env.HTTPS_PROXY ?? fallback ?? httpProxy);
  const noProxy=[env.no_proxy ?? env.NO_PROXY,'localhost','127.0.0.1','[::1]'].filter(Boolean).join(',');
  return {httpProxy,httpsProxy,noProxy};
}

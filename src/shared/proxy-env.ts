// Keep proxy selection consistent without installing a process-wide dispatcher
// in the bot. Only the isolated Pi process supplies its own settings fallback.
export function readProxyEnvironment(env:NodeJS.ProcessEnv,configured?:string) {
  const read=(key:string)=>env[key]?.trim() || env[key.toUpperCase()]?.trim() || undefined;
  const fallback=configured?.trim() || read('all_proxy');
  const httpProxy=read('http_proxy') ?? fallback;
  const httpsProxy=read('https_proxy') ?? fallback ?? httpProxy;
  return {httpProxy,httpsProxy,noProxy:read('no_proxy')};
}

export function proxyEnvironment(env:NodeJS.ProcessEnv,configured?:string) {
  const raw=readProxyEnvironment(env,configured);
  const normalize=(value?:string)=>value?.replace(/^socks5h:/i,'socks5:');
  const noProxy=[raw.noProxy,'localhost','127.0.0.1','[::1]'].filter(Boolean).join(',');
  return {httpProxy:normalize(raw.httpProxy),httpsProxy:normalize(raw.httpsProxy),noProxy};
}

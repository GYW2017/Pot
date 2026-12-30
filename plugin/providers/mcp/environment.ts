import { proxyEnvironment } from '../../../shared/proxy-env.js';

export function stdioEnvironment(configured:Record<string,string>,platform=process.platform,env=process.env) {
  if (platform!=='win32') return configured;
  const result={...configured};
  const keys=new Set(Object.keys(configured).map(name=>name.toUpperCase()));
  for (const name of ['SystemRoot','TEMP','TMP']) {
    const value=env[name];
    if (value && !keys.has(name.toUpperCase())) result[name]=value;
  }
  return result;
}

export async function httpDispatcher(endpoint:string) {
  const {Agent,EnvHttpProxyAgent,Dispatcher1Wrapper}=await import('undici');
  const {hostname}=new URL(endpoint);
  const {httpsProxy,noProxy}=proxyEnvironment(process.env);
  // Local servers may carry a bearer credential. Avoid even constructing
  // a proxy for loopback, regardless of inherited proxy settings.
  const direct=!httpsProxy || ['localhost','127.0.0.1','[::1]'].includes(hostname);
  const agent=direct ? new Agent() :
    new EnvHttpProxyAgent({httpProxy:'',httpsProxy,noProxy,allowH2:false,proxyTunnel:true});
  // Node's built-in fetch on 22/24 still sends legacy dispatch callbacks.
  return new Dispatcher1Wrapper(agent);
}

import dns from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import { Transform, Writable, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createInflate, createBrotliDecompress } from 'node:zlib';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { Socks5ProxyAgent, request } from 'undici';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import ipaddr from 'ipaddr.js';
import Turndown from 'turndown';
import { BridgeError, publicPage, webFetchResult, webFetchTask, type WebFetchTask } from './protocol.js';
import { allowedBili,biliHosts,xHosts } from '../shared/urls.js';

const { createDocument } = createRequire(import.meta.url)('@mixmark-io/domino') as {
  createDocument(html: string): Document;
};
const maxBytes = 2 * 1024 * 1024;
const maxChars = 48000;
const blocked = () => new BridgeError('WEBFETCH_BLOCKED', 'Only public web pages are accessible.');

export function publicAddress(address: string) {
  if (!ipaddr.isValid(address)) return false;
  const ip = ipaddr.parse(address);
  return ip.range() === 'unicast' && (ip.kind() === 'ipv4' || (ip.toByteArray()[0]! & 0xe0) === 0x20);
}

// Pi normalizes its own settings into the environment before handling requests.
// Match exclusions against the requested hostname, never against its pinned IP.
function proxyFor(url: URL) {
  const env = process.env;
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  const excluded = (env.no_proxy ?? env.NO_PROXY ?? '').toLowerCase().split(/[,\s]+/);
  for (const pattern of excluded) {
    const [name, targetPort] = pattern.split(':');
    if (!name || (targetPort && targetPort !== port)) continue;
    const host = name.replace(/^\*?\./, '');
    if (name === '*' || url.hostname === host || url.hostname.endsWith('.' + host)) return;
  }
  const fallback = env.all_proxy || env.ALL_PROXY;
  const plain = env.http_proxy ?? env.HTTP_PROXY ?? fallback;
  return url.protocol === 'https:' ? env.https_proxy ?? env.HTTPS_PROXY ?? fallback ?? plain : plain;
}

const maxHeaderSize = 32768;
type Page = Readable & { headers: Record<string, string | string[] | undefined>; statusCode?: number };

function headerValue(res: Page, key: string) {
  const value = res.headers[key];
  if (!Array.isArray(value)) return value;
  // Undici exposes duplicates as arrays. Never guess the redirect target
  // or body framing, even when the duplicated values appear identical.
  if (key === 'location') throw blocked();
  if (key === 'content-length' || key === 'content-encoding' || value.some(v => v !== value[0]))
    throw new BridgeError('WEBFETCH_TYPE', 'Ambiguous page headers.');
  return value[0];
}

async function socksPage(
  proxy: URL, url: URL, address: string|undefined, headers: Record<string,string>, signal: AbortSignal,
): Promise<Page> {
  const endpoint=new URL(proxy);
  if (endpoint.protocol === 'socks5h:') endpoint.protocol = 'socks5:';
  const agent = new Socks5ProxyAgent(endpoint, { maxHeaderSize, requestTls: { servername: url.hostname } });
  const pinned = new URL(url);
  if (address) pinned.hostname = address.includes(':') ? '[' + address + ']' : address;
  try {
    const response = await request(pinned, { dispatcher: agent, method: 'GET', headers, signal });
    const {body, statusCode} = response;
    // Discarding a redirect or unsupported body emits an abort error in
    // undici. During normal reads pipeline also observes and propagates it.
    body.once('error', () => { void agent.destroy(); });
    body.once('close', () => { void agent.destroy(); });
    // Some versions of the SOCKS dispatcher don't forward pool options.
    let size = 0;
    for (const [key, values] of Object.entries(response.headers)) {
      for (const value of Array.isArray(values) ? values : [values ?? ''])
        size += Buffer.byteLength(key) + Buffer.byteLength(value) + 4;
    }
    if (size > maxHeaderSize) {
      body.destroy();
      throw new BridgeError('WEBFETCH_SIZE', 'Page headers too large.');
    }
    return Object.assign(body, { statusCode, headers: response.headers });
  } catch (error) {
    void agent.destroy();
    throw error;
  }
}

const remoteDnsHosts=new Set([...allowedBili,...biliHosts,...xHosts,'api.bilibili.com','publish.x.com']);

function loopbackProxy(proxy:URL) {
  return ['localhost','127.0.0.1','::1','[::1]'].includes(proxy.hostname.toLowerCase());
}

function proxyAuthorization(proxy:URL) {
  if (!proxy.username && !proxy.password) return;
  const user=decodeURIComponent(proxy.username),password=decodeURIComponent(proxy.password);
  return 'Basic '+Buffer.from(user+':'+password).toString('base64');
}

// Plain HTTP uses absolute-form forwarding. Untrusted destinations retain
// their checked numeric target in the request URI, while Host identifies the
// public site. This avoids relying on CONNECT :80 support.
function forwardPage(proxy:URL,url:URL,address:string|undefined,headers:Record<string,string>,signal:AbortSignal) {
  const target=new URL(url);
  if (address) target.hostname=address.includes(':') ? '['+address+']' : address;
  const auth=proxyAuthorization(proxy);
  const client=proxy.protocol==='https:' ? https : http;
  return new Promise<Page>((resolve,reject)=>{
    const req=client.get({
      hostname:proxy.hostname.replace(/^\[|\]$/g,''),port:proxy.port ? Number(proxy.port) : proxy.protocol==='https:' ? 443 : 80,
      path:target.href,agent:false,signal,maxHeaderSize,
      headers:{...headers,...(auth && {'Proxy-Authorization':auth})},
    },resolve);
    req.on('error',reject);
  });
}

// Direct and general-purpose proxy traffic remains pinned to a locally
// validated public IP. Exact card hosts may delegate DNS to a loopback proxy
// or to an explicitly remote-resolving socks5h endpoint.
async function getPage(url: URL, signal: AbortSignal): Promise<Page> {
  const configured = proxyFor(url);
  const proxy = configured ? new URL(configured) : undefined;
  const socks = proxy && ['socks:', 'socks5:', 'socks5h:'].includes(proxy.protocol);
  if (proxy && !socks && !['http:', 'https:'].includes(proxy.protocol)) {
    throw new BridgeError('WEBFETCH_PROXY', 'Unsupported proxy protocol.');
  }
  const remoteDns=!!proxy && remoteDnsHosts.has(url.hostname) &&
    (proxy.protocol==='socks5h:' || loopbackProxy(proxy));
  let address:string|undefined;
  if (!remoteDns) {
    const records = await new Promise<LookupAddress[]>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      void dns.lookup(url.hostname, { all: true }).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
    signal.throwIfAborted();
    if (!records.length || records.some(r => !publicAddress(r.address))) throw blocked();
    address = (records.find(r => r.family === 4) ?? records[0]!).address;
  }
  const headers = { Host: url.host, Accept:'text/html, text/plain, text/markdown, application/json, application/xml',
    'User-Agent':'Pot-WebFetch/1.0', 'Accept-Encoding':'gzip, deflate, br' };
  if (proxy && socks) return socksPage(proxy, url, address, headers, signal);
  if (proxy && url.protocol==='http:') return forwardPage(proxy,url,address,headers,signal);
  const client = url.protocol === 'https:' ? https : http;
  const direct = { keepAlive: false, proxyEnv: {} };
  const agent = proxy
    ? new HttpsProxyAgent(proxy, { negotiate: false, signal })
    : new client.Agent(direct);
  return new Promise<Page>((resolve, reject) => {
    const req = client.get({
      hostname: address ?? url.hostname, servername: url.hostname,
      port: url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80,
      path: url.pathname + url.search, agent, signal, maxHeaderSize,
      headers,
    }, resolve);
    req.on('error', reject);
  });
}

async function readBody(res: Page, signal: AbortSignal) {
  const tooLarge = () => new BridgeError('WEBFETCH_SIZE', 'Page too large.');
  if (Number(headerValue(res,'content-length')) > maxBytes) throw tooLarge();
  const encoding = (headerValue(res,'content-encoding') ?? 'identity').trim().toLowerCase();
  const decoder = encoding === 'gzip' ? createGunzip() : encoding === 'br' ? createBrotliDecompress()
    : encoding === 'deflate' ? createInflate() : undefined;
  if (!decoder && encoding !== 'identity') throw new BridgeError('WEBFETCH_TYPE','Unsupported encoding.');
  let received = 0, decoded = 0;
  const chunks: Buffer[] = [];
  const limit = new Transform({
    transform(chunk, _, done) {
      received += chunk.length;
      done(received > maxBytes ? tooLarge() : null, chunk);
    },
  });
  const collect = new Writable({
    write(chunk, _, done) {
      decoded += chunk.length;
      if (decoded > maxBytes) return done(tooLarge());
      chunks.push(chunk);
      done();
    },
  });
  if (decoder) await pipeline(res, limit, decoder, collect, { signal });
  else await pipeline(res, collect, { signal });
  return Buffer.concat(chunks, decoded);
}

function render(source:string, url:URL, type:string, format:NonNullable<WebFetchTask['format']>) {
  let title = url.hostname;
  let content = source;
  if (type==='text/html' || type==='application/xhtml+xml') {
    // Parse markup without a browsing context. No scripts or external assets are loaded.
    const doc = createDocument(source);
    title = doc.title?.replace(/\s+/g,' ').trim().slice(0,180) || title;
    if (format!=='html') {
      for (const node of Array.from(doc.querySelectorAll('script,style,noscript,template,iframe,svg,form,object,embed,[hidden],nav'))) {
        node.parentNode?.removeChild(node);
      }
      const main = doc.querySelector('main') ?? doc.querySelector('article');
      const body = main?.textContent?.trim() ? main : doc.body;
      if (format==='markdown') {
        for (const link of Array.from(body.querySelectorAll('a[href],img[src]'))) {
          const attribute = link.tagName==='A' ? 'href' : 'src';
          try {
            const target = new URL(link.getAttribute(attribute)!,url);
            const clean = publicPage.safeParse(target.href);
            if (clean.success) link.setAttribute(attribute,clean.data);
            else link.removeAttribute(attribute);
          } catch { link.removeAttribute(attribute); }
        }
        content = new Turndown({headingStyle:'atx',codeBlockStyle:'fenced'}).turndown(body);
      } else {
        for (const node of Array.from(body.querySelectorAll('p,br,li,div,h1,h2,h3,h4,h5,h6,tr,section,article'))) {
          node.appendChild(doc.createTextNode('\n'));
        }
        content = (body.textContent ?? '').split(/\r?\n/).map(s=>s.trim().replace(/[ \t]+/g,' ')).filter(Boolean).join('\n');
      }
    }
  }
  content = content.trim();
  if (!content) throw new BridgeError('WEBFETCH_EMPTY','No readable content.');
  return webFetchResult.parse({url:url.href,title,format,contentType:type,
    content:content.slice(0,maxChars).replace(/[\uD800-\uDBFF]$/u,''),truncated:content.length>maxChars});
}

export async function webFetch(input: WebFetchTask, signal: AbortSignal, get = getPage) {
  signal.throwIfAborted();
  const parsed = webFetchTask.safeParse(input);
  if (!parsed.success) throw blocked();
  const { format='markdown',timeout=15 } = parsed.data;
  const deadline = AbortSignal.any([signal,AbortSignal.timeout(timeout*1000)]);
  let url = new URL(parsed.data.url);
  try {
    for (let hops=0; hops<=4; hops++) {
      deadline.throwIfAborted();
      if (parsed.data.allowedHosts && (!parsed.data.allowedHosts.includes(url.hostname) ||
          url.protocol!=='https:' || url.port)) throw blocked();
      // A short link needs only the checked Location. Do not request the
      // landing HTML until the caller actually needs its metadata fallback.
      if (hops && parsed.data.allowedHosts && parsed.data.stopAtHosts?.includes(url.hostname))
        return webFetchResult.parse({url:url.href,format,title:'',contentType:'',content:'',truncated:false,resolvedOnly:true});
      const res = await get(url,deadline);
      try {
        const status = res.statusCode ?? 0;
        const location = [301,302,303,307,308].includes(status) ? headerValue(res,'location') : undefined;
        if (location) {
          const next = publicPage.safeParse(new URL(location,url).href);
          if (!next.success || (url.protocol==='https:' && !next.data.startsWith('https:'))) throw blocked();
          url=new URL(next.data);
          continue;
        }
        if (status<200 || status>=300) throw new BridgeError('WEBFETCH_HTTP_'+status,'Page request failed.');
        const header = headerValue(res,'content-type') ?? '';
        const type = header.split(';')[0]!.trim().toLowerCase();
        if (!/^(?:text\/(?:html|plain|markdown|xml|csv)|application\/(?:json|xml|xhtml\+xml|rss\+xml|atom\+xml))$/.test(type)) {
          throw new BridgeError('WEBFETCH_TYPE','Unsupported document type or encoding.');
        }
        const bytes = await readBody(res, deadline);
        const charset = /charset\s*=\s*["']?([\w-]+)/i.exec(header)?.[1] ??
          /<meta\b[^>]*charset\s*=\s*["']?([\w-]+)/i.exec(bytes.toString('latin1',0,2048))?.[1] ?? 'utf-8';
        deadline.throwIfAborted();
        let decoder: TextDecoder;
        try { decoder = new TextDecoder(charset); }
        catch { decoder = new TextDecoder('utf-8'); }
        return render(decoder.decode(bytes),url,type,format);
      } finally { res.destroy(); }
    }
    throw new BridgeError('WEBFETCH_REDIRECT','Too many redirects.');
  } catch(error) {
    signal.throwIfAborted();
    if (deadline.aborted) throw new BridgeError('TIMEOUT','WebFetch deadline exceeded.');
    if (error instanceof BridgeError) throw error;
    throw new BridgeError('WEBFETCH_FAILED','Could not retrieve the web page.');
  }
}

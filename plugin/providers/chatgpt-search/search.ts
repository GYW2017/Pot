import { z } from 'zod';
import { BridgeError, publicPage, type WebLink, type TokenUsage } from '../../../bridge/protocol.js';
import type { SearchAdapter } from '../../../bridge/provider-plugin.js';
import profile from './profile.js';

function clean(value:string, limit:number) {
  return value.replace(/[\p{Cc}\p{Cf}]/gu,' ').replace(/\s+/g,' ').trim().slice(0,limit);
}

// Accept links only from provider events, never URLs invented in assistant text.
export class SearchSources {
  payload(body:unknown) {
    return Object.assign(body as object,{
      tools:[{type:'web_search',external_web_access:true}],
      include:['reasoning.encrypted_content','web_search_call.action.sources'],
      tool_choice:'auto',parallel_tool_calls:false,
    });
  }
  private completed = false;
  private failure = 'SEARCH_NOT_CALLED';
  private readonly citations = new Map<string,WebLink>();
  private readonly candidates = new Map<string,WebLink>();

  private add(raw:unknown, cited=false) {
    const source = z.object({url:publicPage,title:z.string().optional()}).safeParse(raw).data;
    if (!source) return;
    const links = cited ? this.citations : this.candidates;
    if (links.size < 12) links.set(source.url,{
      url:source.url,title:clean(source.title ?? '',180) || new URL(source.url).hostname,
    });
  }

  private item(raw:unknown) {
    const item = raw as {type?:string;status?:string;action?:{sources?:unknown[];url?:string};
      content?:{annotations?:{type?:string}[]}[]} | null;
    if (item?.type==='web_search_call' && item.status!=='completed') {
      this.failure = item.status==='failed' ? 'SEARCH_FAILED' : 'SEARCH_INCOMPLETE';
    }
    if (item?.type==='web_search_call' && item.status==='completed') {
      this.completed = true;
      if (item.action?.url) this.add(item.action);
      if (Array.isArray(item.action?.sources)) for (const s of item.action.sources) this.add(s);
    }
    if (item?.type==='message' && Array.isArray(item.content)) {
      for (const part of item.content) if (Array.isArray(part?.annotations)) {
        for (const a of part.annotations) if (a?.type==='url_citation') this.add(a,true);
      }
    }
  }

  capture(raw:unknown) {
    const event=raw as {type?:string;item?:unknown;annotation?:{type?:string};response?:{output?:unknown[]}}|null;
    if (event?.type==='response.web_search_call.completed') this.completed=true;
    if (event?.type==='response.web_search_call.failed') this.failure='SEARCH_FAILED';
    if (event?.type==='response.web_search_call.in_progress'||event?.type==='response.web_search_call.searching') {
      this.failure='SEARCH_INCOMPLETE';
    }
    if (event?.type==='response.output_item.done'||event?.type==='response.output_item.added') this.item(event.item);
    if (event?.type==='response.output_text.annotation.added' && event.annotation?.type==='url_citation') {
      this.add(event.annotation,true);
    }
    if ((event?.type==='response.completed'||event?.type==='response.done') && Array.isArray(event.response?.output)) {
      for (const item of event.response.output) this.item(item);
    }
  }

  results(usage?:TokenUsage) {
    if (!this.completed) throw new BridgeError(this.failure,'Hosted search did not complete.',usage);
    const urls = new Set([...this.citations.keys(),...this.candidates.keys()]);
    return [...urls].slice(0,6).map(url=>this.citations.get(url) ?? this.candidates.get(url)!);
  }
}

export default {
  profile,mode:profile.mode,requiresOAuth:true,
  supports:model=>model.provider===profile.provider && model.api==='openai-codex-responses' &&
    model.baseUrl==='https://chatgpt.com/backend-api',
  create:()=>new SearchSources(),
} satisfies SearchAdapter;

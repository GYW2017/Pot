import { createHash } from 'node:crypto';
import { currentAttachment,mediaType } from '../../shared/content.js';
import type { Message,AssetRef } from '../../shared/channel.js';
import type { AudioSource } from '../../shared/audio.js';
import { IdleCache,hour } from '../../shared/idle-cache.js';
import { redactCredentials } from '../../shared/sensitive-text.js';
import { mediaDeadline } from '../../harness/media-retention.js';
import type { ContentRegistry } from '../../harness/content/registry.js';
import { downloadAudio } from '../../plugin/qq/images.js';
import { speechSamples } from '../../plugin/qq/speech.js';

// Audio bytes stay in memory. Cache only the transcript of the same samples
// within one conversation. Transcript text never becomes command input.
export class SpeechInput {
  private readonly cache:IdleCache<string,{group:string;text:string}>;
  private hits=0;
  constructor(private readonly content:ContentRegistry,private readonly load=downloadAudio) {
    this.cache=new IdleCache(content.config.cacheHours.audio*hour);
    content.onChange(()=>{
      this.cache.setTime(content.config.cacheHours.audio*hour);
      if (!content.get('audio')) this.cache.clear();
    });
  }
  snapshot() { return {entries:this.cache.size,hits:this.hits}; }
  clear(matches?:(id:string)=>boolean) {
    if (!matches) return this.cache.clear();
    for (const [id,{group}] of this.cache.values()) if (matches(group)) this.cache.delete(id);
  }
  enabled() { return !!this.content.get('audio')?.supports('audio/pcm','transcribe'); }
  async resolve(message:Message,asset:AssetRef,source:AudioSource,signal:AbortSignal,allowed:()=>boolean) {
    const provider=this.content.get('audio');
    const valid=()=>{
      signal.throwIfAborted();
      mediaDeadline(message);
      return allowed() && provider===this.content.get('audio') && message.attachments.includes(asset) &&
        !message.isSelf && !message.clipped && source.id===asset.id && mediaType(asset.kind)==='voice' &&
        currentAttachment(message,asset);
    };
    if (!provider || !this.enabled() || !valid()) return;
    const bytes=await this.load(source,signal);
    if (!valid()) return;
    const data=await speechSamples(bytes,signal);
    if (!valid()) return;
    const request={task:'transcribe' as const,mediaType:'audio/pcm',data};
    if (provider.accepts?.(request)===false) return;
    const group=message.groupId;
    const key=createHash('sha256').update(JSON.stringify([group,'stt/v1'])).update(data).digest('hex');
    const cached=this.cache.get(key);
    if (cached) { this.hits++; return cached.text; }
    const result=await provider.analyze(request,signal);
    if (!valid() || result.status!=='ok') return;
    const raw=redactCredentials(result.text).trim();
    if (!raw) return;
    const text='语音转写：'+(raw.length>470 ? raw.slice(0,469)+'…' : raw);
    this.cache.set(key,{group,text});
    return text;
  }
}

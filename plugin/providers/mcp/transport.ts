import type { JsonRpcMessage, McpTransport } from '@earendil-works/pi-mcp';
import { BridgeError } from '../../../shared/errors.js';

const record=(value:unknown):value is Record<string,unknown>=>
  !!value && typeof value==='object' && !Array.isArray(value);

// Pi checks the shape of every tool before returning a page. Filter only
// responses correlated with our tools/list requests. Leave envelope, cursor,
// headers, error and all other protocol validation to the SDK.
export function catalogTransport(raw:McpTransport) {
  const lists=new Map<string,()=>void>();
  const invalidNames=new Set<string>();
  let stopped=false;
  raw.onClose(()=>{stopped=true;});
  function page(message:JsonRpcMessage):JsonRpcMessage {
    if ('method' in message) return message;
    const finish=lists.get(String(message.id));
    if (!finish) return message;
    finish();
    if (!('result' in message) || !record(message.result) || !Array.isArray(message.result.tools)) return message;
    const original=message.result.tools;
    const tools=original.filter(item=>{
      if (!record(item) || typeof item.name!=='string' || !item.name.trim()) return false;
      if (record(item.inputSchema)) return true;
      // Never let a broken entry disambiguate a duplicate name.
      invalidNames.add(item.name);
      return false;
    });
    if (tools.length===original.length) return message;
    console.warn('MCP 目录已跳过 '+(original.length-tools.length)+' 项格式无效的工具。');
    return {...message,result:{...message.result,tools}};
  }

  const transport:McpTransport={
    sendsHeaders:raw.sendsHeaders,
    setProtocolVersion:value=>raw.setProtocolVersion?.(value),
    start:()=>raw.start(),
    onClose:listener=>raw.onClose(listener),
    onError:listener=>raw.onError(listener),
    onMessage:listener=>raw.onMessage(message=>listener(page(message))),
    async send(message,options) {
      if (!('method' in message && message.method==='tools/list' && 'id' in message))
        return raw.send(message,options);
      const id=String(message.id);
      const finish=()=>{
        lists.delete(id);
        options?.signal?.removeEventListener('abort',finish);
      };
      lists.set(id,finish);
      options?.signal?.addEventListener('abort',finish,{once:true});
      try {await raw.send(message,options);}
      catch (error) {finish();throw error;}
    },
    async close() {
      for (const finish of lists.values()) finish();
      await raw.close();
      // A second close() may resolve immediately after a failed shutdown.
      // Only the raw transport's close event confirms the resource is gone.
      if (!stopped) throw new BridgeError('TASK_CLOSE','Transport shutdown not confirmed.');
    },
  };
  return {transport,invalidNames,stopped:()=>stopped};
}

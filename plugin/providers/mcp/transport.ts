import type { JsonRpcMessage, McpTransport } from '@earendil-works/pi-mcp';
import { BridgeError } from '../../../shared/errors.js';

const record=(value:unknown):value is Record<string,unknown>=>
  !!value && typeof value==='object' && !Array.isArray(value);

// Normalize only replies correlated with our tools/list and tools/call
// requests, before Pi validates catalog entries and defaults missing content.
export function catalogTransport(raw:McpTransport) {
  const pending=new Map<string,{method:string;finish:()=>void}>();
  const invalidNames=new Set<string>();
  let stopped=false;
  raw.onClose(()=>{stopped=true;});
  function response(message:JsonRpcMessage):JsonRpcMessage {
    if ('method' in message) return message;
    const request=pending.get(String(message.id));
    if (!request) return message;
    request.finish();
    if (!('result' in message) || !record(message.result)) return message;
    if (request.method==='tools/call') {
      const result=message.result;
      // Preserve the distinction between a legitimate empty content array
      // and a broken success envelope that the SDK would turn into one.
      if (result.isError!==true && result.content===undefined && result.structuredContent===undefined)
        return {jsonrpc:'2.0',id:message.id,error:{code:-32603,message:'Missing tool result.'}};
      return message;
    }
    if (!Array.isArray(message.result.tools)) return message;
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
    onMessage:listener=>raw.onMessage(message=>listener(response(message))),
    async send(message,options) {
      if (!('method' in message && (message.method==='tools/list' || message.method==='tools/call') && 'id' in message))
        return raw.send(message,options);
      const id=String(message.id);
      const finish=()=>{
        pending.delete(id);
        options?.signal?.removeEventListener('abort',finish);
      };
      pending.set(id,{method:message.method,finish});
      options?.signal?.addEventListener('abort',finish,{once:true});
      try {await raw.send(message,options);}
      catch (error) {finish();throw error;}
    },
    async close() {
      for (const request of pending.values()) request.finish();
      await raw.close();
      // A second close() may resolve immediately after a failed shutdown.
      // Only the raw transport's close event confirms the resource is gone.
      if (!stopped) throw new BridgeError('TASK_CLOSE','Transport shutdown not confirmed.');
    },
  };
  return {transport,invalidNames,stopped:()=>stopped};
}

import type { CallToolResult } from '@earendil-works/pi-mcp';
import { httpDispatcher,stdioEnvironment } from './environment.js';
import { catalogTransport } from './transport.js';
import { hash } from '../../../shared/storage.js';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import type { ServicePlugin } from '../../../harness/service-plugin.js';
import type { TaskTool,TaskSource } from '../../../harness/tasks/api.js';
import { untilAborted } from '../../../shared/abort.js';
import { containsCredentials,redactCredentials } from '../../../shared/sensitive-text.js';
import { BridgeError } from '../../../shared/errors.js';
import { toolSpecSchema } from '../../../shared/tool-contract.js';

const text=z.string().min(1).max(4096).refine(s=>!s.includes('\0'));
const options=z.strictObject({
  // An operator grant, never a server-supplied annotation.
  tools:z.array(z.string().min(1).max(128)).min(1).max(256),
  connection:z.discriminatedUnion('transport',[
    z.strictObject({transport:z.literal('stdio'),command:text.refine(isAbsolute),
      args:z.array(text).max(64).default([]),env:z.record(z.string().regex(/^[A-Za-z_]\w*$/),text).default({})}),
    z.strictObject({transport:z.literal('http'),url:z.url().max(2048).refine(value=>{
      const url=new URL(value);
      return !url.username && !url.password && !url.hash && (url.protocol==='https:' ||
        (url.protocol==='http:' && ['127.0.0.1','[::1]','localhost'].includes(url.hostname)));
    }),bearer:text.optional()}),
  ]),
  timeoutMs:z.int().min(1000).max(300000).default(30000),
});
const invalid=()=>new BridgeError('TASK_PROVIDER','External tool unavailable.');

function toolResult(result:CallToolResult,accepts?:(value:unknown)=>boolean) {
  // Provider diagnostics can contain paths, user records or credentials.
  if (result.isError!==undefined && typeof result.isError!=='boolean') throw invalid();
  if (result.isError) return {isError:true,data:'工具未完成请求，请核对参数或选择其他工具。'};
  if (accepts && !accepts(result.structuredContent)) throw invalid();
  const empty='工具执行完成，未返回文本。不要据此推断查询无匹配或操作已生效。';
  const structured=result.structuredContent;
  if (structured!==undefined) return {data:typeof structured==='string' && !structured.trim() ? empty : structured};

  const parts:string[]=[];
  for (const item of result.content) {
    if (!item || typeof item.type!=='string') throw invalid();
    if (item.type!=='text') continue;
    if (typeof item.text!=='string') throw invalid();
    parts.push(item.text);
  }
  const data=parts.join('\n');
  if (data.trim()) return {data};
  // Non-text content alone cannot be represented by this task adapter.
  if (parts.length!==result.content.length) throw invalid();
  return {data:empty};
}

function prepare(raw:unknown):TaskSource {
  const {connection,tools,timeoutMs}=options.parse(raw);
  const approved=new Set(tools);
  if (tools.length!==approved.size) throw invalid();
  return {
    serviceKey:hash(connection.transport==='http' ? new URL(connection.url).origin : JSON.stringify([connection.command,connection.args])),
    async open(signal,own) {
      signal.throwIfAborted();
      const [{McpClient,StdioTransport,StreamableHttpTransport,normalizeMcpInputSchema,isMcpInputSchemaDeclarable},
        {compile}]=await Promise.all([import('@earendil-works/pi-mcp'),import('@earendil-works/pi-schema')]);
      const client=new McpClient({name:'pot',version:'1.0',requestTimeoutMs:timeoutMs,connectTimeoutMs:Math.min(timeoutMs,12000)});
      const maxMessageBytes=1024*1024;
      const dispatcher=connection.transport==='http' ? await httpDispatcher(connection.url) : undefined;
      const rawTransport=connection.transport==='stdio'
        ? new StdioTransport({command:connection.command,args:connection.args,
          inheritEnv:false,env:stdioEnvironment(connection.env),maxMessageBytes,maxStderrBytes:4096})
        : new StreamableHttpTransport({
          url:connection.url,openGetStream:false,maxMessageBytes,
          headers:connection.bearer ? {Authorization:'Bearer '+connection.bearer} : {},
          fetch:(input,init)=>{
            if (new URL(input).href!==new URL(connection.url).href) throw invalid();
            const request={...init,redirect:'error' as const,dispatcher};
            return fetch(input,request);
          },
        });
      const {transport,invalidNames,stopped}=catalogTransport(rawTransport);
      const close=async()=>{
        // Pi detaches its transport before awaiting close, even when
        // shutdown fails. Keep the actual handle available for retries.
        try {
          try { await client.close(); }
          catch (error) { if (!stopped()) throw error; }
          if (!stopped()) await transport.close();
        } finally {
          await dispatcher?.destroy();
        }
      };
      own?.(close);
      try {
        await untilAborted(signal,()=>client.connect(transport));
        let cached:TaskTool[]|undefined;
        let closed=false,generation=0;
        const invalidate=()=>{generation++;cached=undefined;};
        client.onClose(()=>{closed=true;invalidate();});
        client.onNotification('notifications/tools/list_changed',invalidate);
        return {
          close,get closed(){return closed;},
          async discover(abort,options) {
            abort.throwIfAborted();
            if (options?.reuseCatalog===false) invalidate();
            if (cached) return cached;
            const version=generation;
            const current=()=>{
              if (closed || generation!==version) throw new BridgeError('TOOL_POLICY_CHANGED','Tool catalog changed.');
            };
            invalidNames.clear();
            const offered=await client.listTools({signal:abort,timeoutMs});
            current();
            const items:TaskTool[]=[];
            const counts=new Map<string,number>();
            for (const t of offered) counts.set(t.name,(counts.get(t.name)??0)+1);
            for (const tool of offered) {
              if (!approved.has(tool.name)) continue;
              try {
                if (invalidNames.has(tool.name) || counts.get(tool.name)!==1) throw invalid();
                const rawSchema=JSON.stringify([tool.inputSchema,tool.outputSchema]);
                if (Buffer.byteLength(rawSchema)>32768 || containsCredentials(rawSchema) ||
                    !isMcpInputSchemaDeclarable(tool.inputSchema)) throw invalid();
                const parameters=normalizeMcpInputSchema(tool.inputSchema);
                const input=compile(parameters);
                const output=tool.outputSchema && compile(tool.outputSchema);
                // Use local aliases for provider APIs that reject punctuation.
                const spec=toolSpecSchema.parse({name:'op_'+tools.indexOf(tool.name),
                  description:redactCredentials([tool.name,tool.description].filter(Boolean).join(' · ')).slice(0,512),
                  parameters});
                items.push({spec,accepts:input.check,async invoke(args,signal,progress) {
                  signal.throwIfAborted();
                  current();
                  if (!input.check(args)) throw invalid();
                  const result=await client.callTool(tool.name,args,{signal,timeoutMs,onProgress:()=>progress()});
                  current();
                  return toolResult(result,output?.check);
                }});
              } catch {console.warn('MCP 工具定义无效，已跳过授权列表中第 '+(tools.indexOf(tool.name)+1)+' 项。');}
            }
            current();
            if (!items.length) throw invalid();
            items.sort((a,b)=>a.spec.name.localeCompare(b.spec.name));
            if (options?.reuseCatalog!==false) cached=items;
            return items;
          },
        };
      } catch (error) {
        if (!own) await close();
        throw error;
      }
    },
  };
}

export default {id:'mcp',tasks:prepare} satisfies ServicePlugin;

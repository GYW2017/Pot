import {appendFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
const report=event=>appendFileSync(process.argv[2],JSON.stringify(event)+'\n');
report({boot:true,inherited:!!process.env.POT_MCP_TEST_PRIVATE});
const spec={type:'object',properties:{q:{type:'string',maxLength:32}},required:['q'],additionalProperties:false};
let listed=false;
const revision=process.argv[3]==='revision';
for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params}=JSON.parse(line);
  if (id==null) continue;
  report({method,params:method==='tools/call'?params:undefined});
  if (revision && method==='tools/list' && !listed) {
    listed=true;
    process.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/tools/list_changed'})+'\n');
  }
  const malformed=process.argv[3]==='broken-page';
  const result=method==='initialize' ? {protocolVersion:params.protocolVersion,capabilities:{tools:{listChanged:true}},
      serverInfo:{name:'example',version:'1'}} :
    malformed && method==='tools/list' ? {tools:[null,{}, {name:42,inputSchema:spec},
      {name:'details',inputSchema:spec},{name:'details',inputSchema:null},
      {name:'broken',inputSchema:[]},{name:'lookup',inputSchema:spec}]} :
    method==='tools/list' ? {tools:['private_admin','lookup','details'].map(name=>({
      name,description:'SCHEMA_ONLY_IN_TASK '+name,inputSchema:revision && name==='details'?{type:'object',description:'x'.repeat(35000)}:spec,
    }))} :
    process.argv[3]==='errors' && method==='tools/call' ? (params.arguments.q==='rejected'
      ? {isError:true,content:[{type:'text',text:'private-diagnostics'}]} : {}) :
    revision && method==='tools/call'?{isError:true,content:[{type:'text',text:'invalid request https://example.org/private /home/local/work.csv internal-employee-456'}]}:
    method==='tools/call' ? {content:[{type:'text',text:'unused'}],
      structuredContent:{answer:params.name==='lookup'?'row-9':'verified',query:params.arguments.q}}:{};
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\n');
}

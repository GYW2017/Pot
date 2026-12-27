import {appendFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
const report=event=>appendFileSync(process.argv[2],JSON.stringify(event)+'\n');
report({boot:true,inherited:!!process.env.POT_MCP_TEST_PRIVATE});
const spec={type:'object',properties:{q:{type:'string',maxLength:32}},required:['q'],additionalProperties:false};
for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params}=JSON.parse(line);
  if (id==null) continue;
  report({method,params:method==='tools/call'?params:undefined});
  const result=method==='initialize' ? {protocolVersion:params.protocolVersion,capabilities:{tools:{}},
      serverInfo:{name:'example',version:'1'}} :
    method==='tools/list' ? {tools:['private_admin','lookup','details'].map(name=>({
      name,description:'SCHEMA_ONLY_IN_TASK '+name,inputSchema:spec,
    }))} :
    method==='tools/call' ? {content:[{type:'text',text:'unused'}],
      structuredContent:{answer:params.name==='lookup'?'row-9':'verified',query:params.arguments.q}}:{};
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\n');
}

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {connect} from 'node:net';
import dns from 'node:dns';
import tls from 'node:tls';
import {getGlobalDispatcher} from '../../bin/node_modules/undici/index.js';
import {stdioEnvironment} from '../../bin/plugin/providers/mcp/environment.js';
import {taskCatalog} from '../../bin/harness/tasks/catalog.js';
import {localTls} from './local-tls.mjs';

test('Windows stdio gets only the system baseline and explicit overrides, ignoring key case',()=>{
  const env={SystemRoot:'system',TEMP:'original',TMP:'temp',API_KEY:'secret',PATH:'host'};
  const config={temp:'custom',EXPLICIT:'ok'};
  assert.deepEqual(stdioEnvironment(config,'win32',env),{...config,SystemRoot:'system',TMP:'temp'});
  assert.deepEqual(stdioEnvironment({},'win32',env),{SystemRoot:'system',TEMP:'original',TMP:'temp'});
  assert.deepEqual(stdioEnvironment(config,'linux',env),{temp:'custom',EXPLICIT:'ok'});
});

function proxyEnv(t) {
  const saved={};
  for (const name of Object.keys(process.env)) {
    if (!/^(https?|all|no)_proxy$/i.test(name)) continue;
    saved[name]=process.env[name];
    delete process.env[name];
  }
  t.after(()=>{
    for (const name of Object.keys(process.env)) if (/^(https?|all|no)_proxy$/i.test(name)) delete process.env[name];
    Object.assign(process.env,saved);
  });
}

function source(url) {
  const connection={transport:'http',url,bearer:'test-only'};
  const [type]=taskCatalog({types:{demo:{enabled:true,description:'demo',provider:'mcp',
    options:{connection,tools:['lookup'],timeoutMs:3000}}}});
  return type.source;
}

test('MCP uses a private HTTPS tunnel and leaves global fetch and loopback routes alone',async t=>{
  const destination=await localTls(t,async(req,res)=>{
    assert.equal(req.headers.authorization,'Bearer test-only');
    assert.equal(req.url,'/mcp');
    let body='';
    for await (const chunk of req) body+=chunk;
    const {id,method,params}=JSON.parse(body);
    if (id===undefined) {res.writeHead(202);res.end();return;}
    const result=method==='initialize' ? {protocolVersion:params.protocolVersion,capabilities:{tools:{}},
      serverInfo:{name:'local',version:'1'}} : {tools:[{name:'lookup',inputSchema:{type:'object'}}]};
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({jsonrpc:'2.0',id,result}));
  });
  if (!destination) return;
  const previous=tls.getCACertificates();
  tls.setDefaultCACertificates([destination.ca.toString()]);
  t.after(()=>tls.setDefaultCACertificates(previous));
  proxyEnv(t);
  const original=getGlobalDispatcher();
  const tunnels=[],proxy=createServer();
  proxy.on('connect',(req,socket,head)=>{
    tunnels.push(req.url);
    assert.equal(req.headers.authorization,undefined);
    const upstream=connect(destination.server.address().port,'127.0.0.1',()=>{
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    socket.on('error',()=>upstream.destroy());
    upstream.on('error',()=>socket.destroy());
  });
  proxy.listen(0,'127.0.0.1');
  await once(proxy,'listening');
  t.after(()=>proxy.close());
  process.env.ALL_PROXY='http://127.0.0.1:'+proxy.address().port;
  const signal=AbortSignal.timeout(7000);
  const remote=source('https://mcp.invalid/mcp');
  const client=await remote.open(signal);
  try {
    assert.deepEqual((await client.discover(signal)).map(item=>item.spec.name),['op_0']);
  } finally {await client.close();}
  assert.ok(tunnels.length && tunnels.every(host=>host==='mcp.invalid:443'));
  const count=tunnels.length;
  process.env.NO_PROXY='mcp.invalid';
  const lookup=dns.lookup;
  const direct=t.mock.method(dns,'lookup',(host,options,callback)=>{
    assert.equal(host,'mcp.invalid');
    return lookup('127.0.0.1',options,callback);
  });
  const bypass=source('https://mcp.invalid:'+destination.server.address().port+'/mcp');
  await (await bypass.open(signal)).close();
  assert.ok(direct.mock.callCount()>0);
  direct.mock.restore();
  let hits=0;
  const local=createServer((req,res)=>{hits++;res.writeHead(403);res.end();});
  local.listen(0,'127.0.0.1');
  await once(local,'listening');
  t.after(()=>local.close());
  delete process.env.NO_PROXY;
  await assert.rejects(source('http://127.0.0.1:'+local.address().port+'/mcp').open(signal));
  assert.ok(hits>0);
  assert.equal(signal.aborted,false);
  assert.equal(tunnels.length,count);
  assert.equal(getGlobalDispatcher(),original);
});

test('failed HTTP session deletion still closes the real MCP transport and releases its dispatcher',async t=>{
  let deletes=0;
  const server=createServer(async(req,res)=>{
    if (req.method==='DELETE') {deletes++;req.socket.destroy();return;}
    let body='';
    for await (const chunk of req) body+=chunk;
    const {id,params}=JSON.parse(body);
    if (id===undefined) {res.writeHead(202);res.end();return;}
    res.writeHead(200,{'content-type':'application/json','mcp-session-id':'fixture-session'});
    res.end(JSON.stringify({jsonrpc:'2.0',id,result:{protocolVersion:'2025-11-25',
      capabilities:{tools:{}},serverInfo:{name:'local',version:'1'}}}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const client=await source('http://127.0.0.1:'+server.address().port+'/mcp').open(AbortSignal.timeout(4000));
  await client.close();
  assert.equal(deletes,1);
  assert.equal(client.closed,true);
  await client.close();
  assert.equal(deletes,1);
});

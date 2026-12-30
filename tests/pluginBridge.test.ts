import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { AppStore } from '../src/main/storage/appStore';
import { testCrypto } from './fixtures/testCrypto';
import { AgentStore } from '../src/main/agent/agentStore';
import { LocalBridgeServer } from '../src/main/mcp/localBridgeServer';
import { ConnectionRegistry } from '../src/main/drivers/registry';
import { LocalToolStore } from '../src/main/tools/localTools';
import { ScriptHost } from '../src/main/plugins/scriptHost';
import { ExtensionGrants } from '../src/main/plugins/extensionGrants';
import type { McpBridgeStatus } from '../src/shared/types/agent';

const root = mkdtempSync(join(tmpdir(),'cb-bridge-plugins-'));
const worker = join(root,'sandbox.cjs');
let store: AppStore, agent: AgentStore, registry: ConnectionRegistry, tools: LocalToolStore;
let grants: ExtensionGrants, host: ScriptHost, bridge: LocalBridgeServer, status: McpBridgeStatus;
let mcpToken:string;
beforeAll(()=>buildSync({entryPoints:['src/main/plugins/sandbox.ts'],bundle:true,platform:'node',outfile:worker}));
beforeEach(async()=>{
  const profile = mkdtempSync(join(root,'desktop-'));
  const crypto = testCrypto(profile);
  store = new AppStore(profile,crypto);
  agent = new AgentStore(profile,crypto);
  agent.saveConfig({mcpBridge:{...agent.getConfig().mcpBridge, enabled:true, port:0, excludeProd:true}});
  registry = new ConnectionRegistry();
  tools = new LocalToolStore(join(profile,'plugins'));
  grants = new ExtensionGrants(profile);
  registry.plugins.attach(tools);
  host = new ScriptHost(registry,tools,worker,grants);
  bridge = new LocalBridgeServer(profile,'cli.cjs',store,registry,agent,host.capabilities);
  status = await bridge.start();
  mcpToken=bridge.changeClient({kind:'create',policy:{name:'Test',connections:['*'],tools:['builtin:*','plugin:*'],discovery:'flat'}}).token!;
  expect(status.running).toBe(true);
});
afterEach(async()=>{
  host.cancelAll();
  await bridge.stop();
  await registry.disconnectAll();
});
afterAll(()=>rmSync(root,{recursive:true,force:true}));

async function install(path:string) {
  const preview = await tools.preview(resolve('examples',path+'.cbp'));
  tools.install(preview.token);
  return preview.tool;
}
async function request(path:string, body?:unknown, token=path==='/mcp'?mcpToken:status.cliToken) {
  return fetch(status.url+path,{
    method:body===undefined?'GET':'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
    body:body===undefined?undefined:JSON.stringify(body),
  });
}
async function rpc(method:string, params?:unknown) {
  const reply = await request('/mcp',{jsonrpc:'2.0',id:1,method,params});
  expect(reply.status).toBe(200);
  return reply.json();
}
const plugins = '/api/v1/plugins';
const run = (id:string, args:unknown)=>request(plugins+'/run',{id,arguments:args});
const mcpList = async()=> (await rpc('tools/list')).result.tools;
const mcpCall = (name:string, args:unknown)=>rpc('tools/call',{name,arguments:args});

it('exposes only explicitly authorized actions with identical parameters, results, independent revocation and audit',async()=>{
  const item=await install('sdk/actions');
  const {pinComputation}=await import('../src/main/plugins/panelAi');
  const payload={samples:[10,15,20,35],unit:'ms'};
  const result={type:'json',value:{count:4,average:20,max:35,unit:'ms'}};
  const call=(action:string,args:unknown)=>request(plugins+'/run',{id:item.id,action,arguments:args});
  const before=await mcpList();
  expect(()=>grants.grant(item,'ai',true)).toThrow();
  expect(()=>grants.grant(item,'mcp:action:missing',true)).toThrow();
  expect((await call('summary',payload)).status).toBe(404);
  grants.grant(item,'ai:action:summary',true);
  const snapshot=pinComputation(item,grants)!;
  const [first]=host.capabilities.agentTools();
  expect(first.pluginAction).toBe('summary');
  expect((await first.execute(payload,{} as never)).data).toEqual(result);
  expect(await mcpList()).toHaveLength(before.length);
  grants.grant(item,'ai:action:exceed',true);
  expect(snapshot()).toBe(false);
  const pinned=pinComputation(item,grants)!;
  expect(pinned.actions?.map(a=>a.id)).toEqual(['summary','exceed']);
  grants.grant(item,'mcp:action:summary',true);
  grants.grant(item,'mcp:action:exceed',true);
  grants.grant(item,'cli:action:summary',true);
  const entries=(await mcpList()).slice(before.length);
  expect(entries.map((p:{name:string})=>p.name)).toEqual(host.capabilities.agentTools().map(t=>t.name));
  expect(entries[0].name).toMatch(/^cb_example_batch_stat__summary_[0-9a-f]{16}$/);
  expect(entries[1].name).not.toEqual(entries[0].name);
  expect(entries[0].inputSchema).toEqual(first.definition.function.parameters);
  const {plugins:listed}=await (await request(plugins)).json();
  expect(listed).toMatchObject([{id:item.id,action:'summary',kind:'action',inputSchema:entries[0].inputSchema}]);
  expect(JSON.parse((await mcpCall(first.name,payload)).result.content[0].text)).toEqual(result);
  expect((await (await call('summary',payload)).json()).result).toEqual(result);
  expect((await call('exceed',payload)).status).toBe(404);
  expect((await run(item.id,{text:'anything'})).status).toBe(404);
  for(const bad of [{text:'private-marker'},{...payload,samples:['private-marker']},{...payload,unit:'private-marker'},
    {...payload,connectionId:'private-marker'},{...payload,samples:[]}]){
    expect((await call('summary',bad)).status).toBe(400);
    expect((await mcpCall(first.name,bad)).result.isError).toBe(true);
    await expect(first.execute(bad,{} as never)).rejects.toThrow(/动作参数/);
  }
  const old=host.capabilities.list('mcp')[0];
  grants.grant(item,'mcp:action:summary',false);
  expect((await mcpCall(first.name,payload)).error.code).toBe(-32601);
  const second=await mcpCall(entries[1].name,{samples:[2,5,7],rule:{threshold:3,operator:'gt'}});
  expect(JSON.parse(second.result.content[0].text).value).toEqual([5,7]);
  grants.grant(item,'mcp:action:summary',true);
  await expect(old.invoke(payload,{})).rejects.toThrow(/授权/);
  expect(pinned()).toBe(true);
  grants.grant(item,'ai:action:summary',false);
  expect(first.authorized?.()).toBe(false);
  expect(pinned()).toBe(false);
  expect(host.capabilities.agentTools().map(t=>t.pluginAction)).toEqual(['exceed']);
  const logs=agent.getAuditLogs();
  expect(logs.some(log=>log.toolName==='[CLI] '+item.id+'/summary' && !log.success)).toBe(true);
  expect(JSON.stringify(logs)).not.toMatch(/private-marker|samples|threshold/);
});

it('separates discovery and calls, rechecks a live grant, and never logs input or output',async()=>{
  const item=await install('sdk/word-panel');
  const before=status.exposedToolCount;
  const args={text:'private sample input'};
  expect((await request(plugins,undefined,'invalid')).status).toBe(401);
  expect(await (await request(plugins)).json()).toEqual({plugins:[]});
  expect((await run(item.id,args)).status).toBe(404);
  grants.grant(item,'ai',true);
  const [ai]=host.capabilities.agentTools();
  expect(await mcpList()).toHaveLength(before);
  expect((await run(item.id,args)).status).toBe(404);
  grants.grant(item,'mcp',true);
  expect(bridge.getStatus().exposedToolCount).toBe(before+1);
  const name=ai.name;
  expect(await mcpList()).toContainEqual(expect.objectContaining({name,inputSchema:ai.definition.function.parameters}));
  const output=await mcpCall(name,args);
  expect(JSON.parse(output.result.content[0].text)).toMatchObject({type:'json',value:{words:3}});
  expect((await run(item.id,args)).status).toBe(404);
  expect((await mcpCall(name,{...args,connectionId:'prod'})).result.isError).toBe(true);
  grants.grant(item,'cli',true);
  const {plugins:listed}=await (await request(plugins)).json();
  expect(listed).toMatchObject([{id:item.id,kind:'text',inputSchema:{additionalProperties:false}}]);
  expect(JSON.stringify(listed)).not.toContain('scriptHash');
  const [pin]=host.capabilities.list('cli');
  grants.grant(item,'mcp',false);
  expect(ai.authorized?.()).toBe(true);
  expect(pin.authorized()).toBe(true);
  expect((await mcpCall(name,args)).error.code).toBe(-32601);
  expect(await mcpList()).toHaveLength(before);
  const result=await (await run(item.id,args)).json();
  expect(result.result).toEqual(JSON.parse(output.result.content[0].text));
  for (const bad of [{...args,events:[]},{text:'文'.repeat(23000)}, {text:null}, {...args,id:item.id}]) {
    expect((await run(item.id,bad)).status).toBe(400);
  }
  grants.grant(item,'cli',false);
  grants.grant(item,'cli',true);
  await expect(pin.invoke(args,{})).rejects.toThrow(/授权/);
  const logs=agent.getAuditLogs();
  expect(logs.some(log=>log.toolName==='[MCP] '+item.id && log.success)).toBe(true);
  expect(logs.some(log=>log.toolName==='[CLI] '+item.id && !log.success)).toBe(true);
  expect(JSON.stringify(logs)).not.toMatch(/private sample|characters|words/);
  tools.setEnabled(item.id,false);
  expect(await (await request(plugins)).json()).toEqual({plugins:[]});
  expect((await run(item.id,args)).status).toBe(404);
  tools.uninstall(item.id);
  expect(host.capabilities.agentTools()).toEqual([]);
});

it('discards an in-flight result if its grant is revoked and immediately granted again',async()=>{
  const tool=await install('sdk/word-panel');
  grants.grant(tool,'cli',true);
  grants.grant(tool,'mcp',true);
  const [mcp]=host.capabilities.list('mcp');
  const [cli]=host.capabilities.list('cli');
  // ScriptHost takes the job lock synchronously and awaits authorization before entering the sandbox.
  const inFlight=mcp.invoke({text:'do not return'},{});
  grants.grant(tool,'mcp',false);
  grants.grant(tool,'mcp',true);
  host.invalidate();
  await expect(inFlight).rejects.toThrow(/授权|已取消/);
  expect(mcp.authorized()).toBe(false);
  expect(host.capabilities.list('mcp')[0].authorized()).toBe(true);
  expect(await cli.invoke({text:'ok'},{})).toMatchObject({type:'json',value:{words:1}});
  const next=cli.invoke({text:'uninstalled'},{});
  tools.uninstall(tool.id);
  host.invalidate();
  await expect(next).rejects.toThrow(/已取消|卸载/);
  expect((await run(tool.id,{text:'gone'})).status).toBe(404);
});

it('removes a pipeline if a required step disappears, without exposing its members',async()=>{
  const pipeline=await install('sdk/pipeline');
  grants.grant(pipeline,'cli',true);
  expect(host.capabilities.list('cli')).toEqual([]);
  const step=await install('sdk/uppercase');
  await install('sdk/text-stats');
  const [pin]=host.capabilities.list('cli');
  expect(host.capabilities.list('cli').map(p=>p.info.id)).toEqual([pipeline.id]);
  expect((await (await run(pipeline.id,{text:'demo demo'})).json()).result.type).toBe('table');
  tools.setEnabled(step.id,false);
  expect(pin.authorized()).toBe(false);
  expect((await run(pipeline.id,{text:'demo'})).status).toBe(404);
});

it('executes Binlog analyzers on an allowed live MySQL session and only returns the script result',async()=>{
  const tool=await install('optional/binlog');
  grants.grant(tool,'cli',true);
  grants.grant(tool,'mcp',true);
  expect(host.capabilities.list('mcp')).toHaveLength(0);
  const mysql=await install('optional/mysql');
  const { startBinlogServer }=createRequire(import.meta.url)('./fixtures/mysql-binlog.cjs');
  const server=await startBinlogServer();
  const args={connectionId:'Fixture',file:'mysql-bin.000001',position:4,limit:20,text:'UPDATE'};
  try {
    const connection=store.saveConnection({
      id:'loopback',name:'Fixture',type:'mysql',env:'dev',host:'127.0.0.1',port:server.port,
      username:'demo',password:'demo',readOnly:true,createdAt:'',updatedAt:'',
      connectorId:mysql.id,connectorSource:'local',
      ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},ssl:{enabled:false,rejectUnauthorized:true},
    });
    expect((await run(tool.id,args)).status).toBe(400);
    expect((await registry.connect(store.resolveConnection(connection))).status).toBe('connected');
    const [pin]=host.capabilities.list('mcp');
    const result=await (await run(tool.id,args)).json();
    expect(result).toMatchObject({result:{type:'table',rows:[['shop.orders','UPDATE',1,88,368,456]]}});
    expect(Object.keys(result)).toEqual(['result']);
    const output=await mcpCall(pin.toolName,args);
    expect(JSON.parse(output.result.content[0].text)).toEqual(result.result);
    expect(JSON.stringify(result)).not.toMatch(/demo|info|password|events|connectionId/);
    for (const extra of [{file:'../mysql-bin.000001'},{limit:501},{position:1},{events:[]}]) {
      expect((await run(tool.id,{...args,...extra})).status).toBe(400);
    }
    agent.saveConfig({schemaOnlyPrivacy:true});
    expect((await run(tool.id,args)).status).toBe(400);
    agent.saveConfig({schemaOnlyPrivacy:false,mcpBridge:{...agent.getConfig().mcpBridge,allowedConnectionIds:['other']}});
    expect((await mcpCall(pin.toolName,args)).error.code).toBe(-32601);
    agent.saveConfig({mcpBridge:{...agent.getConfig().mcpBridge,allowedConnectionIds:[]}});
    const modified=store.saveConnection({...connection,username:'changed',savedSecrets:[]});
    expect((await mcpCall(pin.toolName,args)).result.isError).toBe(true);
    expect((await run(tool.id,args)).status).toBe(400);
    await registry.disconnect(modified.id);
    expect((await registry.connect(store.resolveConnection(modified))).status).toBe('connected');
    const after=await mcpCall(pin.toolName,args);
    expect(JSON.parse(after.result.content[0].text)).toEqual(result.result);
    store.saveConnection({...modified,env:'prod'});
    expect((await run(tool.id,args)).status).toBe(400);
    tools.setEnabled(mysql.id,false);
    expect(pin.authorized()).toBe(false);
    expect(host.capabilities.list('mcp')).toHaveLength(0);
  } finally {
    await registry.disconnectAll();
    await server.close();
  }
},20000);

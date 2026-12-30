import { testCrypto } from './fixtures/testCrypto';
import { buildSync } from 'esbuild';
import { afterEach, beforeAll, beforeEach, afterAll, expect, it, vi } from 'vitest';
import { streamChatCompletion } from '../src/main/agent/llmClient';
import { AgentOrchestrator } from '../src/main/agent/orchestrator';
import type { AppStore } from '../src/main/storage/appStore';
import type { AgentStore } from '../src/main/agent/agentStore';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalToolStore } from '../src/main/tools/localTools';
import { buildToolPackage } from '../src/main/tools/buildPackage';
import { ScriptHost } from '../src/main/plugins/scriptHost';
import { ExtensionGrants } from '../src/main/plugins/extensionGrants';
import { createServer, type Socket } from 'node:net';
import { once } from 'node:events';
import { ProtocolHost } from '../src/main/plugins/protocolHost';
import { setPluginReporter } from '../src/main/diagnostics/capture';
import { ConnectionRegistry } from '../src/main/drivers/registry';
import type { LocalTool } from '../src/shared/types/localTools';

vi.mock('../src/main/agent/llmClient',()=>({streamChatCompletion:vi.fn()}));

const dir=mkdtempSync(join(tmpdir(),'cb-extension-tests-'));
const worker=join(dir,'sandbox.cjs');
let store:LocalToolStore;
let host:ScriptHost;
let perms:ExtensionGrants;
let profile:string;
beforeAll(()=>buildSync({entryPoints:['src/main/plugins/sandbox.ts'],outfile:worker,platform:'node',bundle:true}));
beforeEach(()=>{
  profile=mkdtempSync(join(dir,'profile-'));
  store=new LocalToolStore(profile);
  perms=new ExtensionGrants(profile);
  host=new ScriptHost(new ConnectionRegistry(),store,worker,perms);
});
afterEach(()=>{ host?.cancelAll(); setPluginReporter(); });
afterAll(()=>rmSync(dir,{force:true,recursive:true}));

async function install(name:string, source?:string) {
  const base='examples/sdk/'+name+'/';
  const file=(n:string)=>existsSync(base+n)?readFileSync(base+n):undefined;
  const code=source===undefined ? file('index.mjs')??file('index.wasm') : Buffer.from(source);
  const archive=buildToolPackage(file('manifest.json')!,code,file('panel.html'));
  const path=join(profile,name+'.cbp');
  writeFileSync(path,archive);
  return store.install((await store.preview(path)).token)[0];
}
function run(tool:LocalTool,text:string) {
  return host.run({requestId:randomUUID(),text,id:tool.id,scriptHash:tool.scriptHash!,version:tool.version});
}

it('requires bound tools to use the main-process grants even for a plausible text envelope',async()=>{
  const tool=await install('bound-tool');
  await expect(run(tool,JSON.stringify({kind:'connections',text:'',connections:[
    {role:'source',columns:[{name:'price',type:'int',primaryKey:false}]},
  ]}))).rejects.toThrow(/授权匹配的连接/);
});

it('executes a versioned two-step WebAssembly → QuickJS pipeline and checks dependencies on every invocation',async()=>{
  const pipeline=await install('pipeline');
  await expect(run(pipeline,'test')).rejects.toThrow(/依赖/);
  const upper=await install('uppercase');
  await install('text-stats');
  const output=await run(pipeline,'One one Two');
  expect(output.result).toMatchObject({type:'table',rows:[['ONE',2],['TWO',1]]});
  store.setEnabled(upper.id,false);
  await expect(run(pipeline,'test')).rejects.toThrow(/依赖/);
});

it('reports only the actual failing pipeline member, omitting guest input, errors and rejected requests',async()=>{
  const report=vi.fn();
  setPluginReporter(report);
  const pipeline=await install('pipeline');
  await expect(run(pipeline,'private input')).rejects.toThrow(/依赖/);
  await install('uppercase');
  const child=await install('text-stats','export function run({text}) { throw new Error(text); }');
  await expect(run(child,'a'.repeat(65537))).rejects.toThrow();
  await expect(run({...child,version:'0.0.0'},'invalid')).rejects.toThrow();
  expect(report).not.toHaveBeenCalled();
  await expect(run(pipeline,'private input')).rejects.toThrow(/执行失败/);
  expect(report.mock.calls).toEqual([['execution_failed',{id:child.id,version:child.version}]]);
  setPluginReporter(()=>{ throw new Error('diagnostics failure'); });
  await expect(run(child,'private input')).rejects.toThrow(/执行失败/);
});

it('a protocol plugin codes binary frames on a real session and cannot send without confirmation',async()=>{
  const report=vi.fn();
  setPluginReporter(report);
  const received:Buffer[]=[];
  const sockets=new Set<Socket>();
  const server=createServer(socket=>{
    sockets.add(socket);
    socket.on('data',chunk=>{
      received.push(chunk);
      socket.write('$5\r\nhe');
      setTimeout(()=>socket.write('llo\r\n'),10);
    });
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const addr=server.address();
  if (!addr || typeof addr==='string') throw Error('loopback port');
  let approved=false;
  const changed=vi.fn();
  const api=new ProtocolHost(profile,store,testCrypto(profile),worker,async()=>approved,changed);
  try {
    const plugin=await install('protocol');
    const entry=api.save({pluginId:plugin.id,name:'Loopback',host:'127.0.0.1',port:addr.port});
    await api.connect(entry.id);
    expect(changed).toHaveBeenCalledWith(plugin.id,1);
    await expect(api.send(entry.id,'hello',randomUUID())).rejects.toThrow(/取消/);
    await expect(api.send(entry.id,'a'.repeat(65537),randomUUID())).rejects.toThrow(/输入过大/);
    expect(report).not.toHaveBeenCalled();
    vi.spyOn(store,'extensionFiles').mockReturnValueOnce({assets:new Map(),code:Buffer.from(
      "export function run(){return {type:'text',text:'bad frame'}}")});
    await expect(api.send(entry.id,'private input',randomUUID())).rejects.toThrow(/JSON 帧/);
    expect(report.mock.calls).toEqual([['protocol_failed',{id:plugin.id,version:plugin.version}]]);
    expect(received).toHaveLength(0);
    approved=true;
    expect(await api.send(entry.id,'hello',randomUUID())).toEqual({type:'text',text:'hello'});
    expect(report).toHaveBeenCalledTimes(1);
    expect(Buffer.concat(received).toString()).toBe('*2\r\n$4\r\nPING\r\n$5\r\nhello\r\n');
    expect(()=>api.requireIdle(plugin.id)).toThrow();
    store.setEnabled(plugin.id,false);
    api.invalidate();
    expect(changed).toHaveBeenLastCalledWith(plugin.id,0);
    expect(api.list(plugin.id)[0].connected).toBe(false);
    api.remove(entry.id);
    expect(api.list(plugin.id)).toEqual([]);
  } finally {
    api.close();
    for (const socket of sockets) socket.destroy();
    server.close();
  }
});

it('rejects a non-local protocol profile and preserves the original encrypted file',async()=>{
  const vault=testCrypto(profile);
  const plugin=await install('protocol');
  const path=join(profile,'protocol-endpoints.json');
  const endpoint={pluginId:plugin.id,name:'Loopback',host:'127.0.0.1',port:1234};
  const first=new ProtocolHost(profile,store,vault,worker,async()=>false);
  const saved=first.save(endpoint);
  const rows=JSON.parse(vault.decrypt(JSON.parse(readFileSync(path,'utf8')))!);
  expect(rows[0].origin).toBe('local');
  rows[0].origin='remote';
  const original=JSON.stringify(vault.encrypt(JSON.stringify(rows)));
  writeFileSync(path,original);
  const reopened=new ProtocolHost(profile,store,vault,worker,async()=>false);
  expect(()=>reopened.list(plugin.id)).toThrow(/保留/);
  expect(()=>reopened.save(endpoint)).toThrow(/保留/);
  await expect(reopened.connect(saved.id)).rejects.toThrow();
  expect(readFileSync(path,'utf8')).toBe(original);
});

it('requires explicit grants and revokes stale model calls',async()=>{
  const tool=await install('word-panel');
  expect(host.capabilities.agentTools()).toHaveLength(0);
  perms.grant(tool,'ai',true);
  const [spec]=host.capabilities.agentTools();
  expect(spec.name).toMatch(/^cb_/);
  expect((await spec.execute({text:'hi there'},{} as never)).data).toMatchObject({value:{words:2}});
  perms.grant(tool,'ai',false);
  await expect(spec.execute({text:'denied'},{} as never)).rejects.toThrow(/授权/);
  expect(host.capabilities.agentTools()).toHaveLength(0);
  perms.grant(tool,'ai',true);
  await expect(spec.execute({text:'old-turn'},{} as never)).rejects.toThrow(/授权/);
  const [fresh] = host.capabilities.agentTools();
  expect((await fresh.execute({text:'fresh'},{} as never)).data).toMatchObject({value:{words:1}});
  const network=await install('protocol');
  expect(()=>perms.grant(network,'ai',true)).toThrow();
  await expect(run(network,'HELLO')).rejects.toThrow();
});

it('stops an existing agent loop before forwarding a result after revocation',async()=>{
  const tool = await install('word-panel');
  perms.grant(tool,'ai',true);
  const name = perms.state(tool).name!;
  const ai = new AgentOrchestrator(
    {getConnections:()=>[]} as unknown as AppStore,new ConnectionRegistry(),
    {getConfig:()=>({activeProfileId:'local',profiles:[{id:'local'}],offlineMode:true,permissionMode:'ask'}),
      addAuditLog:vi.fn()} as unknown as AgentStore,signal=>host.capabilities.agentTools(signal));
  const model = vi.mocked(streamChatCompletion);
  model.mockClear();
  model.mockResolvedValueOnce({content:'',reasoning:'',toolCalls:[
    {id:'call-2',name,arguments:JSON.stringify({text:'after revoke'})},
  ]});
  const events: string[] = [];
  await ai.run({runId:randomUUID(),messages:[{role:'user',content:'count'}]},event=>{
    events.push(event.type);
    if(event.type==='tool-end') perms.grant(tool,'ai',false);
  });
  expect(events).toContain('tool-end');
  expect(events.at(-1)).toBe('error');
  expect(model).toHaveBeenCalledTimes(1);
  model.mockClear();
});

it('offers the authorized plugin in a model turn without a database and audits the actual result', async()=>{
  const tool=await install('word-panel');
  perms.grant(tool,'ai',true);
  const name=perms.state(tool).name!;
  const addAuditLog=vi.fn();
  const ai=new AgentOrchestrator(
    {getConnections:()=>[]} as unknown as AppStore, new ConnectionRegistry(),
    {getConfig:()=>({activeProfileId:'local',profiles:[{id:'local'}],offlineMode:true,permissionMode:'ask'}),
      addAuditLog} as unknown as AgentStore,signal=>host.capabilities.agentTools(signal));
  const model=vi.mocked(streamChatCompletion);
  model.mockResolvedValueOnce({content:'',reasoning:'',toolCalls:[
    {id:'call-1',name,arguments:JSON.stringify({text:'hello world'})},
  ]});
  model.mockResolvedValueOnce({content:'two',reasoning:'',toolCalls:[]});
  await ai.run({runId:randomUUID(),messages:[{role:'user',content:'count words'}]},()=>{});
  expect(model.mock.calls[0][0].tools.map(spec=>spec.function.name)).toContain(name);
  const result=model.mock.calls[1][0].messages.find(m=>m.role==='tool');
  expect(JSON.parse(result!.content!)).toMatchObject({type:'json',value:{words:2}});
  expect(addAuditLog).toHaveBeenCalledWith(expect.objectContaining({toolName:name,success:true}));
});

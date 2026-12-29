import { attachTestDriver } from './fixtures/connector';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {PluginCapability} from '../src/main/plugins/capabilities';
import { McpSessions, requestId } from '../src/main/mcp/mcpSessions';
import { AgentStore } from '../src/main/agent/agentStore';
import { ConnectionRegistry } from '../src/main/drivers/registry';
import { LocalBridgeServer } from '../src/main/mcp/localBridgeServer';
import { testCrypto } from './fixtures/testCrypto';
import { AppStore } from '../src/main/storage/appStore';
import { createDemoSqliteFile } from './fixtures/demoSqlite';
import type { ConnectionConfig } from '../src/shared/types/connection';

const tmpDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

function makeTmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'nexusdb-mcp-'));
  tmpDirs.push(d);
  return d;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

async function setupFixture(plugins:PluginCapability[]=[]) {
  const dir = makeTmpDir();
  const devDbPath = path.join(dir, 'dev-shop.sqlite');
  const prodDbPath = path.join(dir, 'prod-shop.sqlite');
  await createDemoSqliteFile(devDbPath);
  await createDemoSqliteFile(prodDbPath);

  const crypto = testCrypto(dir);
  const store = new AppStore(dir, crypto);
  const agentStore = new AgentStore(dir, crypto);
  const registry = new ConnectionRegistry();
  const binding = attachTestDriver(registry,'sqlite');

  const makeSqliteConn = (id: string, name: string, env: 'dev' | 'prod', filePath: string): ConnectionConfig => ({
    id,
    name,
    ...binding, type: 'sqlite',
    env,
    host: 'localhost',
    port: 0,
    filePath,
    ssh: { enabled: false, host: '', port: 22, username: '', authMethod: 'password' },
    ssl: { enabled: false, rejectUnauthorized: true },
    createdAt: '',
    updatedAt: '',
  });

  const devConn = store.saveConnection(makeSqliteConn('conn-dev-sqlite', 'Dev Shop SQLite', 'dev', devDbPath));
  const prodConn = store.saveConnection(makeSqliteConn('conn-prod-sqlite', 'Prod Shop SQLite', 'prod', prodDbPath));

  // Use ephemeral port 0 to avoid port collisions in CI/dev
  agentStore.saveConfig({
    mcpBridge: {
      ...agentStore.getConfig().mcpBridge,
      enabled: true,
      port: 0,
      excludeProd: true,
      allowedConnectionIds: [],
    },
  });

  const cliScriptPath = path.resolve(process.cwd(), 'dist-electron/cli.cjs');
  const bridge = new LocalBridgeServer(dir, cliScriptPath, store, registry, agentStore, {list:()=>plugins});
  const status = await bridge.start();

  cleanups.push(async () => {
    await bridge.stop();
    await registry.disconnectAll();
  });

  return { dir, store, agentStore, registry, bridge, status, devConn, prodConn, cliScriptPath };
}

function slowPlugin(){
  const pending:Array<{signal:AbortSignal;finish:()=>void}>=[];
  const item:PluginCapability={
    info:{id:'demo.slow',name:'慢任务',description:'test',kind:'text',version:'1.0.0',minAppVersion:'2.0.0',inputSchema:{}},
    toolName:'cb_slow',authorized:()=>true,
    invoke:async (_args,{signal})=>{
      if(!signal)throw Error('Missing request signal');
      // The worker may race with cancellation. Even a late success must disappear.
      await new Promise<void>(resolve=>{
        pending.push({signal,finish:resolve});
        signal.addEventListener('abort',()=>resolve(),{once:true});
      });
      return {type:'text',text:'late output'};
    },
  };
  return {pending,item};
}

describe('MCP request cancellation',()=>{
  const call=(id:string|number)=>({jsonrpc:'2.0',method:'tools/call',id,params:{name:'cb_slow',arguments:{}}});
  const cancel=(requestId:string|number)=>({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId,reason:'private reason'}});
  const init={jsonrpc:'2.0',id:'init',method:'initialize',params:{}};
  function client(url:string,token:string){
    return async(body?:unknown,session?:string,signal?:AbortSignal)=>fetch(url,{
      method:body===undefined?'DELETE':'POST',signal,
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',...(session?{'Mcp-Session-Id':session}:{})},
      body:body===undefined?undefined:JSON.stringify(body),
    });
  }

  it('expires only idle sessions and bounds active requests',()=>{
    for(const id of [null,undefined,true,'',1.1,{},'a'.repeat(257)])expect(requestId(id)).toBe(false);
    const sessions=new McpSessions();
    const now=vi.spyOn(Date,'now').mockReturnValue(1000);
    try{
      const active=sessions.open()!;
      const idle=sessions.open()!;
      const client=sessions.find(active);
      const task=sessions.begin(client,0)!;
      for(let i=1;i<128;i++)expect(sessions.begin(client,i)).toBeTruthy();
      expect(sessions.begin(client,128)).toBeUndefined();
      for(let i=2;i<128;i++)expect(sessions.open()).toBeTruthy();
      expect(sessions.open()).toBeUndefined();
      now.mockReturnValue(1000+30*60_000);
      expect(sessions.find(active)).toBe(client);
      expect(sessions.find(idle)).toBeUndefined();
      expect(sessions.open()).toBeTruthy();
      task.release();
      const next=sessions.begin(client,0)!;
      sessions.reset();
      expect(task.controller.signal.aborted).toBe(false);
      expect(next.controller.signal.aborted).toBe(true);
      expect(sessions.find(active)).toBeUndefined();
    }finally{now.mockRestore();}
  });

  it('cancels by session and typed id only, suppresses late results, rejects closed sessions',async()=>{
    const {item,pending}=slowPlugin();
    const {status,agentStore}=await setupFixture([item]);
    const send=client(status.mcpEndpoint,status.token);
    const open=async()=>{
      const res=await send(init);
      expect(res.status).toBe(200);
      expect(res.headers.has('Mcp-Session-Id')).toBe(true);
      return res.headers.get('Mcp-Session-Id')!;
    };
    const a=await open(), b=await open();
    expect(a).not.toEqual(b);
    const first=send(call(0),a);
    await vi.waitFor(()=>expect(pending).toHaveLength(1));
    const second=send(call(0),b);
    await vi.waitFor(()=>expect(pending).toHaveLength(2));
    const duplicate=await send(call(0),a);
    expect((await duplicate.json()).error.code).toBe(-32600);
    expect((await send(cancel(0),'missing')).status).toBe(404);
    expect((await client(status.mcpEndpoint,'wrong')(cancel(0),a)).status).toBe(401);
    await send(cancel('0'),a);
    await send(cancel(0));
    await send({...cancel(0),id:'not-a-notification'},a);
    expect(pending.some(p=>p.signal.aborted)).toBe(false);
    expect((await send(cancel(0),a)).status).toBe(202);
    const response=await first;
    expect(response.status).toBe(204);
    expect(await response.text()).toBe('');
    expect(pending.map(p=>p.signal.aborted)).toEqual([true,false]);
    pending[1].finish();
    expect(await (await second).text()).toContain('late output');
    await send(cancel(0),b);
    expect(pending[1].signal.aborted).toBe(false);
    const third=send(call('job'),a);
    await vi.waitFor(()=>expect(pending).toHaveLength(3));
    expect((await send(undefined,a)).status).toBe(204);
    expect((await third).status).toBe(204);
    expect((await send(call('job'),a)).status).toBe(404);
    const logs=agentStore.getAuditLogs().filter(l=>l.toolName==='[MCP] demo.slow');
    expect(logs.filter(l=>!l.success)).toHaveLength(2);
    expect(logs.filter(l=>l.success)).toHaveLength(1);
    expect(JSON.stringify(logs)).not.toMatch(/late output|private reason/);
  });

  it('invalidates a previous session on a bridge restart and stops an unrelated stateless call on disconnect',async()=>{
    const {item,pending}=slowPlugin();
    const {status,bridge}=await setupFixture([item]);
    const send=client(status.mcpEndpoint,status.token);
    const session=(await send(init)).headers.get('Mcp-Session-Id')!;
    const first=send(call(12),session);
    await vi.waitFor(()=>expect(pending).toHaveLength(1));
    const stop=new AbortController();
    const second=send(call(12),undefined,stop.signal);
    await vi.waitFor(()=>expect(pending).toHaveLength(2));
    stop.abort();
    await expect(second).rejects.toThrow();
    await vi.waitFor(()=>expect(pending[1].signal.aborted).toBe(true));
    expect(pending[0].signal.aborted).toBe(false);
    const settled=Promise.allSettled([first]);
    const next=await bridge.syncWithConfig();
    await settled;
    expect(pending[0].signal.aborted).toBe(true);
    expect((await client(next.mcpEndpoint,next.token)(call(13),session)).status).toBe(404);
  });

  it('signals a SQL read, ignores a late reply and leaves the saved connection open',async()=>{
    const {devConn,registry,status,store,agentStore}=await setupFixture();
    const send=client(status.mcpEndpoint,status.token);
    const session=(await send(init)).headers.get('Mcp-Session-Id')!;
    expect(session).toBeTruthy();
    await registry.connect(store.resolveConnection(devConn));
    const adapter=registry.getSqlAdapter(devConn.id);
    const data=await adapter.executeQuery('SELECT 1');
    let executing:AbortSignal|undefined;
    vi.spyOn(adapter,'executeQuery').mockImplementationOnce(async (_sql,_db,signal)=>{
      executing=signal;
      await new Promise<void>(resolve=>signal?.addEventListener('abort',()=>resolve(),{once:true}));
      return data;
    });
    const task=send({...call('q'),params:{name:'sql_readonly_query',arguments:{connectionId:devConn.id,sql:'SELECT 1'}}},session);
    await vi.waitFor(()=>expect(executing).toBeTruthy());
    await send(cancel('q'),session);
    expect((await task).status).toBe(204);
    expect(executing?.aborted).toBe(true);
    expect(agentStore.getAuditLogs()[0].success).toBe(false);
    expect(registry.getSqlAdapter(devConn.id)).toBe(adapter);
  });

  it('stdio cancels an active and a queued request without waiting for their replies',async()=>{
    const {item,pending}=slowPlugin();
    const {dir,cliScriptPath}=await setupFixture([item]);
    const child=spawn(process.execPath,[cliScriptPath,'mcp','--bridge-file',path.join(dir,'bridge.json')],{windowsHide:true});
    let stdout='';
    child.stdout.setEncoding('utf8').on('data',data=>{stdout+=data;});
    const closed=new Promise(resolve=>child.once('close',resolve));
    const send=(body:unknown)=>child.stdin.write(JSON.stringify(body)+'\n');
    try{
      send(init);send(call(4));send(call(5));
      await vi.waitFor(()=>expect(pending).toHaveLength(1),{timeout:4000});
      send(cancel('4'));send(cancel(5));send(cancel(4));
      send({jsonrpc:'2.0',method:'ping',id:6});
      child.stdin.end();
      await vi.waitFor(()=>expect(pending[0].signal.aborted).toBe(true),{timeout:2000});
      expect(await closed).toBe(0);
      expect(pending).toHaveLength(1);
      expect(stdout.trim().split(/\r?\n/).map(line=>JSON.parse(line).id)).toEqual(['init',6]);
      expect(stdout).not.toMatch(/late output|private reason/);
    }finally{
      if(child.exitCode===null)child.kill();
      pending.forEach(job=>job.finish());
    }
  },12000);
});

describe('Local MCP Server & nexusdb CLI Bridge', () => {
  it('encrypts bridge bearer token at rest and supports regeneration', () => {
    const dir = makeTmpDir();
    const crypto = testCrypto(dir);
    const agentStore = new AgentStore(dir, crypto);

    const token1 = agentStore.getConfig().mcpBridge.token;
    expect(token1.length).toBeGreaterThanOrEqual(32);

    const raw = fs.readFileSync(path.join(dir, 'nexusdb-agent.json'), 'utf8');
    expect(raw).not.toContain(token1);

    const reloaded = new AgentStore(dir, testCrypto(dir)).getConfig();
    expect(reloaded.mcpBridge.token).toBe(token1);

    const updated = agentStore.regenerateBridgeToken();
    expect(updated.mcpBridge.token).not.toBe(token1);
    expect(updated.mcpBridge.token.length).toBeGreaterThanOrEqual(32);
  });

  it('serves Streamable HTTP MCP JSON-RPC with Bearer auth, PROD shielding, auto-connect and audit logs', async () => {
    const { dir, agentStore, bridge, status, devConn, prodConn } = await setupFixture();
    expect(status.running).toBe(true);
    expect(status.port).toBeGreaterThan(0);

    const bridgeFile = path.join(dir, 'bridge.json');
    expect(fs.existsSync(bridgeFile)).toBe(true);

    // Health endpoint works without auth
    const healthResp = await fetch(`${status.url}/api/v1/health`);
    expect(healthResp.status).toBe(200);
    const healthJson = (await healthResp.json()) as { ok: boolean };
    expect(healthJson.ok).toBe(true);

    // Protected endpoints reject missing/invalid token
    const unauthResp = await fetch(status.mcpEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(unauthResp.status).toBe(401);

    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${status.token}`,
    };

    // MCP initialize
    const initResp = await fetch(status.mcpEndpoint, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(initResp.status).toBe(200);
    const initJson = (await initResp.json()) as { result: { serverInfo: { name: string } } };
    expect(initJson.result.serverInfo.name).toBe('nexusdb-studio');

    // MCP notification returns 202
    const notifResp = await fetch(status.mcpEndpoint, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(notifResp.status).toBe(202);

    // MCP tools/list exposes only read-only tools (no write tools, no render_chart)
    const listToolsResp = await fetch(status.mcpEndpoint, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    const toolsJson = (await listToolsResp.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    const toolNames = toolsJson.result.tools.map((t) => t.name);
    expect(toolNames).toContain('list_connections');
    expect(toolNames).toContain('sql_get_schema');
    expect(toolNames).toContain('sql_readonly_query');
    expect(toolNames).not.toContain('render_chart');
    expect(toolNames).not.toContain('sql_execute_write');
    expect(toolNames).not.toContain('ssh_exec_write');

    // list_connections excludes PROD by default
    const listConnResp = await fetch(status.mcpEndpoint, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'list_connections', arguments: {} },
      }),
    });
    const listConnJson = (await listConnResp.json()) as {
      result: { content: Array<{ text: string }> };
    };
    const conns = JSON.parse(listConnJson.result.content[0].text) as Array<{ id: string }>;
    expect(conns.map((c) => c.id)).toEqual([devConn.id]);

    // sql_readonly_query auto-connects dev SQLite and queries rows
    const queryResp = await fetch(status.mcpEndpoint, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'sql_readonly_query',
          arguments: {
            connectionId: devConn.id,
            sql: 'SELECT COUNT(*) AS cnt FROM customers',
          },
        },
      }),
    });
    const queryJson = (await queryResp.json()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(queryJson.result.isError).toBeFalsy();
    const queryData = JSON.parse(queryJson.result.content[0].text) as {
      rows: Array<{ cnt: number }>;
    };
    expect(Number(queryData.rows[0].cnt)).toBeGreaterThan(0);

    // Calling tool against PROD connection is blocked
    const prodBlockedResp = await fetch(status.mcpEndpoint, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'sql_readonly_query',
          arguments: {
            connectionId: prodConn.id,
            sql: 'SELECT 1',
          },
        },
      }),
    });
    const prodBlockedJson = (await prodBlockedResp.json()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(prodBlockedJson.result.isError).toBe(true);
    expect(prodBlockedJson.result.content[0].text).toContain('未对 MCP/CLI 授权暴露');

    // Audit log recorded both MCP success and blocked calls
    const logs = agentStore.getAuditLogs();
    expect(logs.some((l) => l.toolName === '[MCP] sql_readonly_query' && l.success)).toBe(true);
    expect(logs.some((l) => l.toolName === '[MCP] sql_readonly_query' && l.decision === 'blocked')).toBe(true);

    // Whitelist enforcement: allow only prod after turning excludeProd off
    agentStore.saveConfig({
      mcpBridge: {
        ...agentStore.getConfig().mcpBridge,
        excludeProd: false,
        allowedConnectionIds: [prodConn.id],
      },
    });
    const listAfterPolicy = await fetch(`${status.url}/api/v1/connections`, {
      headers: { Authorization: `Bearer ${status.token}` },
    });
    const listAfterJson = (await listAfterPolicy.json()) as { connections: Array<{ id: string }> };
    expect(listAfterJson.connections.map((c) => c.id)).toEqual([prodConn.id]);

    // Stopping bridge deletes bridge.json
    await bridge.stop();
    expect(fs.existsSync(bridgeFile)).toBe(false);
  });

  it('enforces CLI REST read-only query guardrails and supports export', async () => {
    const { status, devConn } = await setupFixture();
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${status.token}`,
    };

    // Read-only query blocks DELETE
    const blockedDel = await fetch(`${status.url}/api/v1/query`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        connection: devConn.name,
        sql: 'DELETE FROM customers WHERE id = 99999',
      }),
    });
    expect(blockedDel.status).toBe(400);

    // Explicit allowWrite allows DELETE
    const allowedDel = await fetch(`${status.url}/api/v1/query`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        connection: devConn.name,
        sql: 'DELETE FROM customers WHERE id = 99999',
        allowWrite: true,
      }),
    });
    expect(allowedDel.status).toBe(200);

    // Export CSV
    const expResp = await fetch(`${status.url}/api/v1/export`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        connection: devConn.name,
        table: 'customers',
        format: 'csv',
      }),
    });
    expect(expResp.status).toBe(200);
    const expJson = (await expResp.json()) as { rowCount: number; content: string };
    expect(expJson.rowCount).toBeGreaterThan(0);
    expect(expJson.content).toContain('email');
  });

  it('executes built nexusdb CLI commands and stdio MCP bridge end-to-end', async () => {
    const { dir, devConn, cliScriptPath } = await setupFixture();
    if (!fs.existsSync(cliScriptPath)) {
      throw new Error(`Expected built CLI at ${cliScriptPath}. Run pnpm run build:electron first.`);
    }

    const bridgeFile = path.join(dir, 'bridge.json');

    const runCliAsync = (args: string[]) =>
      new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(process.execPath, [cliScriptPath, ...args], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (c) => (stdout += c.toString('utf8')));
        child.stderr.on('data', (c) => (stderr += c.toString('utf8')));
        child.on('error', reject);
        child.on('close', (status) => resolve({ status, stdout, stderr }));
      });

    // 1. nexusdb status --json
    const statusRun = await runCliAsync(['status', '--json', '--bridge-file', bridgeFile]);
    expect(statusRun.status).toBe(0);
    const statusOut = JSON.parse(statusRun.stdout) as { ok: boolean; allowedConnections: number };
    expect(statusOut.ok).toBe(true);
    expect(statusOut.allowedConnections).toBe(1);

    // 2. nexusdb ls --json
    const lsRun = await runCliAsync(['ls', '--json', '--bridge-file', bridgeFile]);
    expect(lsRun.status).toBe(0);
    const lsOut = JSON.parse(lsRun.stdout) as Array<{ name: string }>;
    expect(lsOut.map((c) => c.name)).toEqual([devConn.name]);

    // 3. nexusdb query --format csv
    const qRun = await runCliAsync([
      'query',
      devConn.name,
      'SELECT id, full_name FROM customers LIMIT 2',
      '--format',
      'csv',
      '--bridge-file',
      bridgeFile,
    ]);
    expect(qRun.status, qRun.stderr).toBe(0);
    expect(qRun.stdout.trim().split(/\r?\n/).length).toBe(3);

    // 4. nexusdb mcp stdio JSON-RPC bridge
    const mcpResponses = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
      const child = spawn(process.execPath, [cliScriptPath, 'mcp', '--bridge-file', bridgeFile], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) {
          reject(new Error(`nexusdb mcp exited ${code}: ${stderr}`));
          return;
        }
        const lines = stdout
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Record<string, unknown>);
        resolve(lines);
      });

      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize', params: {} }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list' }) + '\n');
      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/call',
          params: { name: 'list_connections', arguments: {} },
        }) + '\n'
      );
      child.stdin.end();
    });

    expect(mcpResponses).toHaveLength(3);
    expect(mcpResponses[0].id).toBe(10);
    expect((mcpResponses[1].result as { tools: unknown[] }).tools.length).toBeGreaterThanOrEqual(8);
    const textReply = (mcpResponses[2].result as { content: Array<{ text: string }> }).content[0].text;
    expect(textReply).toContain(devConn.name);
  });
});

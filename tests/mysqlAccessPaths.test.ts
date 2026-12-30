import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import mysql, { type ConnectionOptions } from 'mysql2/promise';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AgentStore } from '../src/main/agent/agentStore';
import { createAgentTools } from '../src/main/agent/tools';
import { ConnectionRegistry } from '../src/main/drivers/registry';
import { LocalBridgeServer } from '../src/main/mcp/localBridgeServer';
import { testCrypto } from './fixtures/testCrypto';
import { AppStore } from '../src/main/storage/appStore';
import { attachTestDriver } from './fixtures/connector';

const cli = resolve('dist-electron/cli.cjs');
const select = 'SELECT id, qty FROM access_items ORDER BY id';
const update = 'UPDATE access_items SET qty = 0 WHERE id = 1';
const rows = [{ id: 1, qty: 9 }, { id: 2, qty: 5 }];

// The child must only see this test's loopback bridge, even on a configured developer machine.
function queryCli(dir: string, id: string, sql: string, ...flags: string[]) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(NEXUS_BRIDGE_|NODE_OPTIONS$)/i.test(key)) delete env[key];
  }
  return new Promise<{ code: number | string; stdout: string; stderr: string }>((done, fail) => {
    execFile(process.execPath, [
      cli, 'query', id, sql, '--format', 'json', '--bridge-file', join(dir, 'bridge.json'), ...flags,
    ], { env, windowsHide: true, timeout: 15000, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error && error.code !== 1) return fail(error);
      done({ code: error?.code ?? 0, stdout, stderr });
    });
  });
}

describe.skipIf(!process.env.CONNBASE_TEST_MYSQL_HOME)('MySQL 8 • read-only access paths', () => {
  let fixture: { options: ConnectionOptions; limited: ConnectionOptions; close(): Promise<void> };
  let writer: mysql.Connection;
  let dir: string;
  let store: AppStore;
  let agentStore: AgentStore;
  let bridge: LocalBridgeServer;
  let status: Awaited<ReturnType<LocalBridgeServer['start']>>;
  let mcpToken:string;
  const registry = new ConnectionRegistry();

  beforeAll(async () => {
    const fixturePath = './fixtures/isolatedMysql.mjs';
    fixture = await (await import(fixturePath)).startIsolatedMysql();
    writer = await mysql.createConnection(fixture.options);
    await writer.query('CREATE TABLE access_items (id INT PRIMARY KEY, qty INT NOT NULL) ENGINE=InnoDB');
    await writer.query('INSERT INTO access_items VALUES (1,9),(2,5)');

    dir = await mkdtemp(join(tmpdir(), 'connbase-access-'));
    const crypto = testCrypto(dir);
    store = new AppStore(dir, crypto);
    agentStore = new AgentStore(dir, crypto);
    const binding = attachTestDriver(registry, 'mysql');
    // The first account can UPDATE. A permissions error from MySQL cannot hide a missing client guard.
    for (const [id, account] of [['client-lock', fixture.options], ['select-only', fixture.limited]] as const) {
      const conn = store.saveConnection({
        id, name: id, ...binding, type: 'mysql', env: 'local', readOnly: true,
        host: '127.0.0.1', port: account.port!, username: account.user, password: account.password, database: 'shop',
        ssh: { enabled: false, host: '', username: '', port: 22, authMethod: 'password' },
        ssl: { enabled: false, rejectUnauthorized: true }, createdAt: '', updatedAt: '',
      });
      expect((await registry.connect(store.resolveConnection(conn))).status).toBe('connected');
    }
    agentStore.saveConfig({
      schemaOnlyPrivacy: false,
      mcpBridge: {
        ...agentStore.getConfig().mcpBridge, enabled: true, port: 0,
        allowedConnectionIds: ['client-lock', 'select-only'],
      },
    });
    bridge = new LocalBridgeServer(dir, cli, store, registry, agentStore, {list:()=>[]});
    status = await bridge.start();
    mcpToken=bridge.changeClient({kind:'create',policy:{name:'Test',connections:['*'],tools:['builtin:*','plugin:*'],discovery:'flat'}}).token!;
    expect(status.running).toBe(true);
  }, 180000);

  afterEach(async () => {
    // Verify committed data over a separate, write-capable mysql2 session after each entry point.
    if (writer) expect((await writer.query(select))[0]).toEqual(rows);
  });

  afterAll(async () => {
    try {
      await bridge?.stop();
      await registry.disconnectAll();
    } finally {
      await writer?.end().catch(() => {});
      await fixture?.close();
      if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
    }
  }, 60000);

  describe.each(['client-lock', 'select-only'])('%s', connectionId => {
    const args = (sql: string) => ({ connectionId, database: 'shop', sql });

    it('AI tools read data and reject writes through both SQL tools', async () => {
      const tools = createAgentTools();
      const ctx = { store, registry, allowedIds: new Set([connectionId]), schemaOnlyPrivacy: false, emitChart: () => {} };
      const read = tools.find(t => t.name === 'sql_readonly_query')!;
      const write = tools.find(t => t.name === 'sql_execute_write')!;
      await expect(read.execute(args(select), ctx)).resolves.toMatchObject({ data: { rows } });
      await expect(read.execute(args(update), ctx)).rejects.toThrow(/只读/);
      await expect(write.execute({ ...args(update), reason: '检查只读锁' }, ctx)).rejects.toThrow(/禁止 AI 写入/);
    });

    it('built CLI reads data and rejects writes even with --write', async () => {
      const read = await queryCli(dir, connectionId, select);
      expect(read.code, read.stderr).toBe(0);
      expect(JSON.parse(read.stdout)).toMatchObject({ hasError: false, results: [{ rows }] });
      const blocked = await queryCli(dir, connectionId, update);
      expect(blocked).toMatchObject({ code: 1, stderr: expect.stringMatching(/只读/) });
      const explicit = await queryCli(dir, connectionId, update, '--write');
      expect(explicit).toMatchObject({ code: 1, stderr: expect.stringMatching(/只读锁/) });
    }, 60000);

    it('stops the active MySQL read on MCP cancellation and can query again',async()=>{
      const headers={'Content-Type':'application/json',Authorization:'Bearer '+mcpToken};
      const send=(request:object,session?:string)=>fetch(status.mcpEndpoint,{
        method:'POST',headers:{...headers,...(session?{'Mcp-Session-Id':session}:{})},
        body:JSON.stringify({jsonrpc:'2.0',...request}),signal:AbortSignal.timeout(15000),
      });
      const init=await send({method:'initialize',id:1});
      const session=init.headers.get('Mcp-Session-Id')!;
      expect(session).toBeTruthy();
      const query=(id:number,sql:string)=>send({method:'tools/call',id,
        params:{name:'sql_readonly_query',arguments:args(sql)}},session);
      const monitor=await mysql.createConnection(connectionId==='client-lock'?fixture.options:fixture.limited);
      const count=async()=>Number((await monitor.query<mysql.RowDataPacket[]>(
        "SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE INFO LIKE 'SELECT id, qty FROM access_items%'"))[0][0].n);
      try{
        // Hold the read behind a real lock. Release it only after MySQL has removed the query.
        await writer.query('LOCK TABLES access_items WRITE');
        const active=query(2,select);
        await vi.waitFor(async()=>expect(await count()).toBe(1),{timeout:3500});
        expect((await send({method:'notifications/cancelled',params:{requestId:2}},session)).status).toBe(202);
        expect((await active).status).toBe(204);
        await vi.waitFor(async()=>expect(await count()).toBe(0),{timeout:3000});
      }finally{
        try{await writer.query('UNLOCK TABLES');}finally{await monitor.end();}
      }
      const repeat=await (await query(3,select)).json();
      expect(JSON.parse(repeat.result.content[0].text)).toMatchObject({rows});
      const log=agentStore.getAuditLogs().find(item=>item.connectionName===connectionId && item.summary==='MCP 调用已取消。');
      expect(log?.success).toBe(false);
    },20000);

    it('HTTP MCP reads data, audits rejected SQL and exposes no write tool', async () => {
      async function call(name: string, sql: string) {
        const response = await fetch(status.mcpEndpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + mcpToken },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args(sql) } }),
          signal: AbortSignal.timeout(5000),
        });
        expect(response.status).toBe(200);
        return response.json();
      }
      const read = await call('sql_readonly_query', select);
      expect(JSON.parse(read.result.content[0].text)).toMatchObject({ rows });
      const blocked = await call('sql_readonly_query', update);
      expect(blocked.result).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/只读/) }] });
      expect(await call('sql_execute_write', update)).toMatchObject({ error: { code: -32601 } });
      expect(agentStore.getAuditLogs()).toContainEqual(expect.objectContaining({
        toolName: '[MCP] sql_readonly_query', connectionName: connectionId, decision: 'blocked', success: false,
      }));
    });
  });
});

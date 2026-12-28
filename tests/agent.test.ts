import { attachTestDriver } from './fixtures/connector';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentStreamEvent } from '../src/shared/types/agent';
import { AgentStore } from '../src/main/agent/agentStore';
import {
  assertReadOnlyShellCommand,
  assertReadOnlySql,
  enforceReadOnlyLimit,
  sanitizeRowsForLlm,
} from '../src/main/agent/guardrails';
import { assertOfflinePolicy, isPrivateOrLocalEndpoint } from '../src/main/agent/llmClient';
import { AgentOrchestrator } from '../src/main/agent/orchestrator';
import { ConnectionRegistry } from '../src/main/drivers/registry';
import { testCrypto } from './fixtures/testCrypto';
import { AppStore } from '../src/main/storage/appStore';
import { createDemoSqliteFile } from './fixtures/demoSqlite';

const tmpDirs: string[] = [];
const servers: http.Server[] = [];

function makeTmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'nexusdb-agent-'));
  tmpDirs.push(d);
  return d;
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((r) => s.close(() => r()));
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Agent guardrails, Xinchuang offline mode & ReAct orchestrator', () => {
  it('enforces read-only SQL & Shell guardrails and redacts sensitive fields', () => {
    expect(() => assertReadOnlySql('SELECT * FROM orders')).not.toThrow();
    expect(() => assertReadOnlySql('DELETE FROM orders WHERE id = 1')).toThrow();
    expect(() => assertReadOnlySql('SELECT 1; DROP TABLE orders')).toThrow();

    expect(enforceReadOnlyLimit('SELECT * FROM orders;', 'mysql', 50)).toBe(
      'SELECT * FROM orders LIMIT 50'
    );
    expect(enforceReadOnlyLimit('SELECT * FROM orders', 'mssql', 50)).toBe(
      'SELECT TOP 50 * FROM orders'
    );

    expect(() => assertReadOnlyShellCommand('df -h')).not.toThrow();
    expect(() => assertReadOnlyShellCommand('docker ps')).not.toThrow();
    expect(() => assertReadOnlyShellCommand('rm -rf /tmp/foo')).toThrow();
    expect(() => assertReadOnlyShellCommand('echo x > /etc/hosts')).toThrow();

    const redacted = sanitizeRowsForLlm([
      { id: 1, email: 'test@example.com', password_hash: 'secret123', api_token: 'tok_999' },
    ]);
    expect(redacted.rows[0].password_hash).toBe('***[REDACTED]***');
    expect(redacted.rows[0].api_token).toBe('***[REDACTED]***');
    expect(redacted.rows[0].email).toBe('test@example.com');

    const schemaOnly = sanitizeRowsForLlm([{ id: 1, name: 'Sensitive' }], { schemaOnly: true });
    expect(schemaOnly.rows).toHaveLength(0);
    expect(schemaOnly.privacyNotice).toContain('Schema-Only');
  });

  it('enforces Xinchuang offline isolation policy against external internet endpoints', () => {
    expect(isPrivateOrLocalEndpoint('http://127.0.0.1:11434/v1')).toBe(true);
    expect(isPrivateOrLocalEndpoint('http://10.0.0.1:8000/v1')).toBe(true);
    expect(isPrivateOrLocalEndpoint('http://192.168.0.1:8000/v1')).toBe(true);
    expect(isPrivateOrLocalEndpoint('https://api.deepseek.com/v1')).toBe(false);

    expect(() => assertOfflinePolicy('http://10.0.0.1:8000/v1', true)).not.toThrow();
    expect(() => assertOfflinePolicy('https://api.deepseek.com/v1', true)).toThrow(/离线隔离/);
    expect(() => assertOfflinePolicy('https://api.deepseek.com/v1', false)).not.toThrow();
  });

  it('encrypts AI API keys at rest in AgentStore', () => {
    const dir = makeTmpDir();
    const crypto = testCrypto(dir);
    const agentStore = new AgentStore(dir, crypto);

    agentStore.saveProfile({
      id: 'custom-ds',
      name: 'My DeepSeek',
      kind: 'deepseek-builtin',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'fixture-model-key',
      model: 'deepseek-chat',
    });

    const raw = fs.readFileSync(path.join(dir, 'nexusdb-agent.json'), 'utf8');
    expect(raw).not.toContain('fixture-model-key');

    const reloaded = new AgentStore(dir, testCrypto(dir)).getConfig();
    expect(reloaded.profiles.find((p) => p.id === 'custom-ds')?.apiKey).toBe(
      'fixture-model-key'
    );
  });

  it('runs full ReAct tool-calling loop with read-only SQL, SVG chart, and mandatory PROD write approval', async () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'agent-demo.sqlite');
    await createDemoSqliteFile(dbPath);

    let turn = 0;
    const mockPort = await new Promise<number>((resolve) => {
      const srv = http.createServer((_req, res) => {
        turn++;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });

        if (turn === 1) {
          // Turn 1: call read-only SQL query + chart tool
          const evt = {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_sql_1',
                      function: {
                        name: 'sql_readonly_query',
                        arguments: JSON.stringify({
                          connectionId: 'prod-sqlite',
                          database: 'agent-demo.sqlite',
                          sql: 'SELECT status, COUNT(*) AS cnt FROM orders GROUP BY status',
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          };
          res.write(`data: ${JSON.stringify(evt)}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
        } else if (turn === 2) {
          // Turn 2: call render_chart + propose a PROD write that MUST trigger approval even in auto mode!
          const evt = {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_chart_1',
                      function: {
                        name: 'render_chart',
                        arguments: JSON.stringify({
                          title: '订单状态分布',
                          type: 'bar',
                          xKey: 'status',
                          yKey: 'cnt',
                          data: [
                            { status: 'completed', cnt: 4 },
                            { status: 'pending', cnt: 1 },
                          ],
                        }),
                      },
                    },
                    {
                      index: 1,
                      id: 'call_write_1',
                      function: {
                        name: 'sql_execute_write',
                        arguments: JSON.stringify({
                          connectionId: 'prod-sqlite',
                          database: 'agent-demo.sqlite',
                          sql: "UPDATE orders SET status = 'archived' WHERE id = 1",
                          reason: 'Test prod approval gate',
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          };
          res.write(`data: ${JSON.stringify(evt)}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
        } else {
          // Turn 3: Final text response
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: { content: '已完成订单统计分析。' } }] })}\n\n`
          );
          res.write('data: [DONE]\n\n');
          res.end();
        }
      });
      servers.push(srv);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });

    const crypto = testCrypto(dir);
    const appStore = new AppStore(dir, crypto);
    const agentStore = new AgentStore(dir, crypto);
    const registry = new ConnectionRegistry();
    const binding = attachTestDriver(registry,'sqlite');

    const conn = appStore.saveConnection({
      id: 'prod-sqlite',
      name: '生产示例库',
      ...binding, type: 'sqlite',
      env: 'prod',
      host: 'localhost',
      port: 0,
      filePath: dbPath,
      ssh: { enabled: false, host: '', port: 22, username: '', authMethod: 'password' },
      ssl: { enabled: false, rejectUnauthorized: true },
      createdAt: '',
      updatedAt: '',
    });
    await registry.connect(appStore.resolveConnection(conn));

    agentStore.saveProfile({
      id: 'mock-llm',
      name: 'Mock Local LLM',
      kind: 'openai-compatible',
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      model: 'mock-model',
    });
    agentStore.saveConfig({ activeProfileId: 'mock-llm', permissionMode: 'auto', offlineMode: true });

    const orchestrator = new AgentOrchestrator(appStore, registry, agentStore);
    const events: AgentStreamEvent[] = [];
    let approvalTriggered = false;

    await orchestrator.run(
      {
        runId: 'run-test-1',
        context: {connectionId: conn.id},
        messages: [{ role: 'user', content: '分析订单状态分布' }],
        permissionMode: 'auto', // Even in auto mode, PROD write MUST pause for approval!
      },
      (ev) => {
        events.push(ev);
        if (ev.type === 'tool-approval' && ev.toolCall.approvalId) {
          approvalTriggered = true;
          // Reject the PROD write to verify safety gate
          orchestrator.resolveApproval(ev.toolCall.approvalId, false);
        }
      }
    );

    expect(approvalTriggered).toBe(true);
    expect(events.some((e) => e.type === 'chart' && e.chart.title === '订单状态分布')).toBe(true);
    expect(events.some((e) => e.type === 'done' && e.finalText.includes('已完成订单统计分析'))).toBe(
      true
    );

    const audits = agentStore.getAuditLogs();
    expect(audits.length).toBeGreaterThanOrEqual(3);
    expect(audits.some((a) => a.toolName === 'sql_execute_write' && a.decision === 'rejected')).toBe(
      true
    );

    await registry.disconnectAll();
  });
});

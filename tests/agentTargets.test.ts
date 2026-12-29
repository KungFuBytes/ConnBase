import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentStore } from '../src/main/agent/agentStore';
import { streamChatCompletion } from '../src/main/agent/llmClient';
import { AgentOrchestrator } from '../src/main/agent/orchestrator';
import type { AgentToolSpec } from '../src/main/agent/tools';
import { ConnectionRegistry } from '../src/main/drivers/registry';
import { AppStore } from '../src/main/storage/appStore';
import type { AgentReadScope, AgentRunRequest, AgentStreamEvent } from '../src/shared/types/agent';
import { attachTestDriver } from './fixtures/connector';
import { createDemoSqliteFile } from './fixtures/demoSqlite';
import { testCrypto } from './fixtures/testCrypto';

vi.mock('../src/main/agent/llmClient', () => ({ streamChatCompletion: vi.fn() }));
const provider = vi.mocked(streamChatCompletion);
const profile = { id: 'mock', name: '本机模拟模型', baseUrl: 'http://127.0.0.1/v1', model: 'mock', kind: 'openai-compatible' as const };
const { name: _name, ...recipient } = profile;
const response = { content: '完成', reasoning: '', toolCalls: [] };
const messages = [{ role: 'user' as const, content: '比较两库的订单量' }];
const query = 'SELECT COUNT(*) AS total FROM orders';
const call = (name: string, connectionId?: string, sql = query) => ({
  name, id: 'repeated-provider-id', arguments: JSON.stringify({ connectionId, sql }),
});
const disposals: Array<() => Promise<void>> = [];
afterEach(async () => {
  provider.mockReset();
  for (const dispose of disposals.splice(0)) await dispose();
});

async function setup(privacy = false) {
  const dir = await mkdtemp(join(tmpdir(), 'connbase-read-scope-'));
  const registry = new ConnectionRegistry();
  disposals.push(async () => {
    await registry.disconnectAll();
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  const crypto = testCrypto(dir);
  const store = new AppStore(dir, crypto);
  const settings = new AgentStore(dir, crypto);
  settings.saveProfile(profile);
  settings.saveConfig({ activeProfileId: profile.id, schemaOnlyPrivacy: privacy, permissionMode: 'auto', offlineMode: true });
  const binding = attachTestDriver(registry, 'sqlite');
  const targets: AgentReadScope['targets'] = [];
  for (const id of ['left', 'right', 'not-selected']) {
    const filePath = join(dir, id + '.sqlite');
    const c = store.saveConnection({
      ...binding, id, name: '同名订单库', type: 'sqlite', env: id === 'right' ? 'prod' : 'local',
      filePath, host: 'localhost', port: 0, createdAt: '', updatedAt: '',
      ssh: { enabled: false, host: '', port: 22, username: '', authMethod: 'password' },
      ssl: { enabled: false, rejectUnauthorized: true },
    });
    if (id === 'not-selected') continue;
    await createDemoSqliteFile(filePath);
    const state = await registry.connect(store.resolveConnection(c));
    expect(state.status, state.error).toBe('connected');
    targets.push({ connectionId: c.id, connectionRevision: c.updatedAt, connectedAt: state.connectedAt! });
  }
  const scope: AgentReadScope = { targets, recipient, schemaOnlyPrivacy: privacy, offlineMode: true, productionConfirmed: true };
  const plugins = vi.fn(() => []);
  const bound:AgentToolSpec[]=[];
  const ai = new AgentOrchestrator(store, registry, settings, plugins, undefined, ()=>bound);
  const readGrant = ai.authorizeTargets(scope);
  const run = async (extra: Partial<AgentRunRequest> = {}) => {
    const events: AgentStreamEvent[] = [];
    await ai.run({ runId: 'compare', readGrant, messages, ...extra }, e => events.push(e));
    return events;
  };
  return { ai, run, scope, readGrant, settings, registry, store, plugins, bound };
}

describe('explicit database comparison grants', () => {
  it('isolates same-name sessions, tags evidence and blocks hidden tools even in Auto', async () => {
    const { run, settings, readGrant, plugins, registry } = await setup();
    const connect = vi.spyOn(registry, 'connect');
    await registry.getSqlAdapter('left').executeQuery('DELETE FROM orders WHERE id=7');
    provider.mockResolvedValueOnce({ ...response, content: '', toolCalls: [
      call('list_connections'), call('sql_readonly_query', 'left'), call('sql_readonly_query', 'right'),
      call('sql_explain', 'right'), call('sql_readonly_query', 'not-selected'), call('sql_get_schema'),
      call('sql_execute_write', 'left', 'DELETE FROM orders'), call('sql_execute_write', 'right', 'DELETE FROM orders'),
      call('sftp_write_file', 'right'), call('ssh_exec_readonly', 'left'),
      call('sql_readonly_query', 'left', 'SELECT 1; DELETE FROM orders'),
    ] }).mockResolvedValueOnce(response);
    const events = await run();
    expect(events.at(-1)?.type).toBe('done');
    const { messages: sent, tools } = provider.mock.calls[1][0];
    expect(tools.map(t => t.function.name)).toEqual([
      'list_connections', 'sql_get_schema', 'sql_get_table_structure', 'sql_readonly_query', 'sql_explain', 'render_chart',
    ]);
    const data = sent.filter(m => m.role === 'tool').map(m => JSON.parse(m.content!));
    expect(data[0].map((c: {id: string}) => c.id).sort()).toEqual(['left', 'right']);
    expect(data[1]).toMatchObject({ connectionId: 'left', evidence: 1, result: { rows: [{ total: 6 }] } });
    expect(data[2]).toMatchObject({ connectionId: 'right', evidence: 2, result: { rows: [{ total: 7 }] } });
    expect(data[3]).toMatchObject({ connectionId: 'right', evidence: 3, result: { explainSql: 'EXPLAIN QUERY PLAN ' + query } });
    expect(data.slice(4, 10).every(d => d.blocked)).toBe(true);
    expect(data.at(-1).error).toBeTruthy();
    expect(sent[0].content).not.toContain('not-selected');
    expect(JSON.stringify(sent)).not.toContain(readGrant);
    expect(JSON.stringify(sent)).not.toContain('connectedAt');
    const records = events.filter(e => e.type === 'tool-end').map(e => e.toolCall);
    expect(new Set(records.map(r => r.id)).size).toBe(records.length);
    expect(records[1]).toMatchObject({ connectionId: 'left', evidence: { number: 1, sql: query + ' LIMIT 50' } });
    expect(records[3]).toMatchObject({ connectionId: 'right', connectionEnv: 'prod',
      evidence: { number: 3, sql: 'EXPLAIN QUERY PLAN ' + query } });
    expect(events.some(e => e.type === 'tool-approval')).toBe(false);
    expect(plugins).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
    const audit = settings.getAuditLogs();
    expect(audit.filter(a => a.success && a.toolName === 'sql_readonly_query').map(a => a.connectionId).sort()).toEqual(['left','right']);
    expect(audit.filter(a => a.decision === 'blocked')).toHaveLength(6);
    for (const id of ['left', 'right']) {
      const count = await registry.getSqlAdapter(id).executeQuery(query);
      expect(count.results[0].rows).toEqual([{ total: id === 'left' ? 6 : 7 }]);
    }
  });

  it.each(['done','revoked','cancelled'])('exposes actions only for a complete set of current targets and audits %s', async state=>{
    const {ai,run,scope,settings,bound}=await setup();
    let enabled=true;
    const execute=vi.fn(async()=>{
      if(state==='revoked')enabled=false;
      if(state==='cancelled')ai.abort('compare');
      return {summary:'已调用插件 demo/compare',data:'transient-result'};
    });
    const pair=scope.targets.map((t,i)=>({id:t.connectionId,revision:t.connectionRevision,name:'同名订单库',role:'input'+i}));
    const action=(name:string,pluginTargets:typeof pair):AgentToolSpec=>({
      name,label:'比较',pluginAction:'compare',pluginId:'demo',pluginTargets,authorized:()=>enabled,risk:'read',
      definition:{type:'function',function:{name,description:'比较',parameters:{type:'object'}}},execute,
    });
    bound.push(action('cb_pair',pair),action('cb_outside',[pair[0],{...pair[1],id:'not-selected'}]),
      action('cb_changed',[{...pair[0],revision:'stale'}]),action('cb_none',[]));
    const calls=['cb_outside','cb_changed','cb_none','cb_pair'].map(name=>({name,id:name,arguments:'{}'}));
    provider.mockResolvedValueOnce({...response,toolCalls:calls}).mockResolvedValueOnce(response);
    const events=await run();
    expect(provider.mock.calls[0][0].tools.map(t=>t.function.name).filter(n=>n.startsWith('cb_'))).toEqual(['cb_pair']);
    expect(execute).toHaveBeenCalledOnce();
    expect(events.at(-1)?.type).toBe(state==='done'?'done':'error');
    const audit=settings.getAuditLogs().filter(log=>log.toolName==='cb_pair');
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({success:state==='done',connectionName:'同名订单库 / 同名订单库'});
    expect(JSON.stringify(audit)).not.toContain('transient-result');
    if(state!=='done'){
      expect(provider).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(events)).not.toContain('transient-result');
    }
  });

  it('rejects bad target selections and mixed permissions before contacting a model', async () => {
    const { ai, run, scope, registry, readGrant } = await setup();
    const [a, b] = scope.targets;
    for (const targets of [[], [a], [a,a], [a,{ ...b, connectionRevision:'wrong' }], [a,{ ...b, connectedAt:'old' }],
      [a,{ ...b, connectionId:'not-selected' }]]) {
      expect(() => ai.authorizeTargets({ ...scope, targets })).toThrow();
    }
    expect(() => ai.authorizeTargets({ ...scope, productionConfirmed: false })).toThrow(/生产/);
    expect(() => ai.authorizeTargets({ ...scope, recipient: { ...recipient, baseUrl: 'http://invalid' } })).toThrow();
    for (const extra of [{ readGrant:'fake' }, { permissionMode:'auto' as const }, { context:{ connectionId:'left' } },
      { schemaOnlyPrivacy:false }, { profileId:'mock' }]) {
      expect((await run(extra)).at(-1)?.type).toBe('error');
    }
    ai.releaseTargets(readGrant);
    expect((await run()).at(-1)?.type).toBe('error');
    const grant = ai.authorizeTargets(scope);
    ai.abortAll();
    expect((await run({readGrant:grant})).at(-1)?.type).toBe('error');
    const grant2 = ai.authorizeTargets(scope);
    await registry.disconnect('right');
    expect((await run({readGrant:grant2})).at(-1)?.type).toBe('error');
    expect(provider).not.toHaveBeenCalled();
  });

  it('discards in-flight results if either session reconnects and keeps the grant invalid', async () => {
    const { registry, store, run } = await setup();
    provider.mockResolvedValueOnce({ ...response, toolCalls: [call('sql_readonly_query','left')] });
    const adapter = registry.getSqlAdapter('left');
    const result = await adapter.executeQuery(query);
    vi.spyOn(adapter,'executeQuery').mockImplementationOnce(async () => {
      await registry.connect(store.resolveConnection(store.getConnectionById('right')!));
      return result;
    });
    const events = await run();
    expect(events.at(-1)?.type).toBe('error');
    expect(events.find(e => e.type === 'tool-end')).toBeUndefined();
    expect((await run()).at(-1)?.type).toBe('error');
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it('keeps schema-only rows, plans and errors private and pins the recipient across requests', async () => {
    const { run, settings } = await setup(true);
    provider.mockResolvedValueOnce({ ...response, toolCalls: [
      call('sql_readonly_query','left', 'SELECT status FROM orders'),
      call('sql_explain','right'), call('sql_readonly_query','right','SELECT * FROM missing'),
    ] }).mockResolvedValueOnce(response);
    const events = await run();
    expect(events.at(-1)?.type).toBe('done');
    const results = provider.mock.calls[1][0].messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content!));
    expect(results[0].result.rows).toEqual([]);
    expect(results[1].result.rows).toEqual([]);
    expect(results[2].error).not.toContain('missing');
    expect(JSON.stringify(results)).not.toContain('completed');
    settings.saveProfile({ ...profile, model: 'changed' });
    expect((await run()).at(-1)?.type).toBe('error');
    expect(provider).toHaveBeenCalledTimes(2);
  });
});

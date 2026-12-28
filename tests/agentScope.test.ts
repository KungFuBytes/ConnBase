import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentStore } from '../src/main/agent/agentStore';
import { streamChatCompletion, type LlmToolCall } from '../src/main/agent/llmClient';
import { AgentOrchestrator } from '../src/main/agent/orchestrator';
import type { ConnectionRegistry } from '../src/main/drivers/registry';
import type { AppStore } from '../src/main/storage/appStore';
import type { AgentRunRequest, AgentStreamEvent } from '../src/shared/types/agent';

vi.mock('../src/main/agent/llmClient', () => ({ streamChatCompletion: vi.fn() }));
afterEach(() => vi.resetAllMocks());

const selected = { id: 'store-a', name: '选中库', type: 'mysql', env: 'dev', database: 'shop' };
const other = { id: 'store-b', name: '未授权库', type: 'mysql', env: 'dev', database: 'private-db' };
const remote = { id: 'server-c', name: '未授权主机', type: 'ssh', env: 'dev' };
const sql = 'UPDATE orders SET reviewed = 1 WHERE id = 3';

function call(name: string, args: Record<string, unknown> = {}): LlmToolCall {
  return { id: 'call-' + name, name, arguments: JSON.stringify(args) };
}

// Use the real orchestration, tool specifications and approval loop. No sockets, credentials or DB.
async function run(
  calls: LlmToolCall[],
  options: Pick<AgentRunRequest, 'context' | 'permissionMode'> = {},
  approval?: Record<string, unknown>
) {
  const connections = [selected, other, remote];
  const store = {
    getConnections: () => connections,
    getConnectionById: vi.fn((id: string) => connections.find(c => c.id === id)),
  };
  const executeQuery = vi.fn(async () => ({ hasError: false, results: [{ affectedRows: 1 }], totalDurationMs: 1 }));
  const registry = {
    getStatuses: () => Object.fromEntries(connections.map(c => [c.id, { status: 'connected' }])),
    getSqlAdapter: vi.fn(() => ({ getSchemaTree: async () => ({ databases: [] }), executeQuery })),
    getSshAdapter: vi.fn(),
  };
  const agentStore = {
    getConfig: () => ({ activeProfileId: 'test', profiles: [{ id: 'test' }], permissionMode: 'agent', offlineMode: true }),
    addAuditLog: vi.fn(),
  };
  const orchestrator = new AgentOrchestrator(
    store as unknown as AppStore,
    registry as unknown as ConnectionRegistry,
    agentStore as unknown as AgentStore
  );
  const model = vi.mocked(streamChatCompletion);
  model.mockResolvedValueOnce({ content: '', reasoning: '', toolCalls: calls });
  model.mockResolvedValueOnce({ content: '完成', reasoning: '', toolCalls: [] });
  const events: AgentStreamEvent[] = [];
  await orchestrator.run({
    runId: 'scope',
    messages: [{ role: 'user', content: '统计订单' }],
    ...options,
  }, event => {
    events.push(event);
    if (event.type === 'tool-approval') {
      orchestrator.resolveApproval(event.toolCall.approvalId!, !!approval, approval);
    }
  });
  expect(events.at(-1)).toMatchObject({ type: 'done', finalText: '完成' });
  expect(model).toHaveBeenCalledTimes(2);
  const { messages, tools } = model.mock.calls[1][0];
  return {
    store, registry, executeQuery,
    prompt: messages[0].content,
    offered: tools.map(t => t.function.name),
    results: messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content!)),
    approvals: events.filter(e => e.type === 'tool-approval'),
    completed: events.filter(e => e.type === 'tool-end').map(e => e.toolCall),
    audits: agentStore.addAuditLog.mock.calls.map(([row]) => row),
  };
}

describe('Agent connection scope', () => {
  it('rejects a stale preview and invalidates an approval if its connection reconnected', async () => {
    const active = {...selected,updatedAt:'current'};
    const store = {getConnectionById:()=>active,getConnections:()=>[active]};
    let connectedAt = 'first';
    const registry = {
      getStatuses:()=>({[selected.id]:{status:'connected',connectedAt}}),
      getSqlAdapter:vi.fn(),
    };
    const ai = new AgentOrchestrator(store as unknown as AppStore,registry as unknown as ConnectionRegistry,
      {getConfig:()=>({activeProfileId:'local',profiles:[{id:'local'}],permissionMode:'agent',offlineMode:true}),
        addAuditLog:vi.fn()} as unknown as AgentStore);
    const model=vi.mocked(streamChatCompletion);
    const request = {runId:'reauth',messages:[{role:'user' as const,content:'update'}]};
    const events:AgentStreamEvent[]=[];
    await ai.run({...request,context:{connectionId:selected.id,connectionRevision:'old'}},event=>events.push(event));
    expect(events.at(-1)?.type).toBe('error');
    expect(model).not.toHaveBeenCalled();
    model.mockResolvedValueOnce({content:'',reasoning:'',toolCalls:[
      call('sql_execute_write',{connectionId:selected.id,sql}),
    ]});
    await ai.run({...request,context:{connectionId:selected.id,connectionRevision:active.updatedAt}},event=>{
      events.push(event);
      if(event.type==='tool-approval') {
        connectedAt='second';
        ai.resolveApproval(event.toolCall.approvalId!,true);
      }
    });
    expect(events.some(e=>e.type==='tool-approval')).toBe(true);
    expect(events.at(-1)).toMatchObject({type:'error', message:expect.stringContaining('连接')});
    expect(registry.getSqlAdapter).not.toHaveBeenCalled();
    expect(model).toHaveBeenCalledTimes(1);
  });

  it('limits both the system prompt and list_connections to the selected connection', async () => {
    const r = await run([
      call('list_connections', { connectionId: other.id }),
      call('sql_get_schema', { connectionId: selected.id }),
    ], { context: { connectionId: selected.id, connectionName: other.name, dbType: 'ssh' } });
    expect(r.prompt).toContain(selected.name);
    expect(r.prompt).toContain(selected.id);
    expect(r.offered).toContain('list_connections');
    expect(r.results[0]).toEqual([expect.objectContaining({ id: selected.id, connected: true })]);
    for (const hidden of [other.name, other.id, other.database, remote.id, remote.name]) {
      expect(r.prompt).not.toContain(hidden);
      expect(JSON.stringify(r.results)).not.toContain(hidden);
    }
    expect(r.registry.getSqlAdapter).toHaveBeenCalledExactlyOnceWith(selected.id);
    expect(r.completed.map(c => c.status)).toEqual(['completed', 'completed']);
  });

  it('offers only local chart rendering without a connection and blocks unsolicited tool calls', async () => {
    const r = await run([
      call('list_connections'), call('sql_get_schema', { connectionId: selected.id }),
      call('sql_execute_write', { connectionId: selected.id, sql }),
    ]);
    expect(r.offered).toEqual(['render_chart']);
    expect(r.prompt).not.toContain(selected.name);
    expect(r.prompt).not.toContain(other.name);
    expect(r.results.map(result => result.blocked)).toEqual([true, true, true]);
    expect(r.approvals).toHaveLength(0);
    expect(r.registry.getSqlAdapter).not.toHaveBeenCalled();
  });

  it('drops stale connection hints and permissions after a connection is deleted', async () => {
    const context = { connectionId: 'deleted-db', connectionName: '已删除连接', database: 'stale-schema' };
    const r = await run([
      call('list_connections'),
      call('sql_get_schema', { connectionId: context.connectionId }),
    ], { context });
    expect(r.offered).toEqual(['render_chart']);
    for (const hint of Object.values(context)) expect(r.prompt).not.toContain(hint);
    expect(r.results.map(result => result.blocked)).toEqual([true, true]);
    expect(r.registry.getSqlAdapter).not.toHaveBeenCalled();
  });

  it('blocks foreign and missing IDs even in auto mode, before reading an SFTP diff', async () => {
    const r = await run([
      call('sql_get_schema', { connectionId: other.id }),
      call('sql_readonly_query', { sql: 'SELECT 1' }),
      call('sql_execute_write', { connectionId: other.id, sql }),
      call('sftp_write_file', { connectionId: remote.id, remotePath: '/settings.txt', newContent: 'test' }),
    ], { context: { connectionId: selected.id }, permissionMode: 'auto' });
    expect(r.registry.getSqlAdapter).not.toHaveBeenCalled();
    expect(r.registry.getSshAdapter).not.toHaveBeenCalled();
    expect(r.store.getConnectionById).not.toHaveBeenCalledWith(other.id);
    expect(r.store.getConnectionById).not.toHaveBeenCalledWith(remote.id);
    expect(r.approvals).toHaveLength(0);
    expect(r.audits).toHaveLength(4);
    for (const row of r.audits) expect(row).toMatchObject({ decision: 'blocked', success: false });
    expect(r.completed.every(c => c.status === 'error' && !c.fileDiff)).toBe(true);
  });

  it('blocks write calls in Ask mode even for the selected connection', async () => {
    const r = await run([call('sql_execute_write', { connectionId: selected.id, sql })],
      { context: { connectionId: selected.id }, permissionMode: 'ask' });
    expect(r.offered).toContain('sql_get_schema');
    expect(r.offered).not.toContain('sql_execute_write');
    expect(r.results[0]).toMatchObject({ blocked: true });
    expect(r.approvals).toHaveLength(0);
    expect(r.registry.getSqlAdapter).not.toHaveBeenCalled();
  });

  it('prevents SFTP preview reads for writes disallowed in Ask mode', async () => {
    const r = await run([
      call('sftp_write_file', { connectionId: remote.id, remotePath: '/settings.txt', newContent: 'test' }),
    ], { context: { connectionId: remote.id }, permissionMode: 'ask' });
    expect(r.registry.getSshAdapter).not.toHaveBeenCalled();
    expect(r.results[0]).toMatchObject({ blocked: true });
    expect(r.audits[0]).toMatchObject({ decision: 'blocked', success: false });
  });

  it('checks the target again after approval edits', async () => {
    const r = await run([call('sql_execute_write', { connectionId: selected.id, sql })],
      { context: { connectionId: selected.id } }, { connectionId: other.id });
    expect(r.approvals).toHaveLength(1);
    expect(r.approvals[0].toolCall.connectionId).toBe(selected.id);
    expect(r.completed[0]).toMatchObject({ status: 'error' });
    expect(r.results[0].error).toMatch(/授权连接/);
    expect(r.audits[0]).toMatchObject({ decision: 'blocked', success: false });
    expect(r.registry.getSqlAdapter).not.toHaveBeenCalled();
  });

  it('allows approved edits that retain the authorized target', async () => {
    const edited = sql + ' AND reviewed = 0';
    const r = await run([call('sql_execute_write', { connectionId: selected.id, sql })],
      { context: { connectionId: selected.id } }, { sql: edited });
    expect(r.approvals).toHaveLength(1);
    expect(r.registry.getSqlAdapter).toHaveBeenCalledExactlyOnceWith(selected.id);
    expect(r.executeQuery).toHaveBeenCalledExactlyOnceWith(edited, undefined);
    expect(r.audits[0]).toMatchObject({ decision: 'approved', success: true });
  });
});

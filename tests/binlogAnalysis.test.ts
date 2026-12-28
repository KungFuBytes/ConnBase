import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AgentRunRequest, AgentStreamEvent, BinlogEvidence, ModelProfile } from '../src/shared/types/agent';
import { analysisMessages, binlogStats, requestForAnalysis } from '../src/shared/utils/binlogAnalysis';
import { AgentOrchestrator } from '../src/main/agent/orchestrator';
import type { AppStore } from '../src/main/storage/appStore';
import type { AgentStore } from '../src/main/agent/agentStore';
import type { ConnectionRegistry } from '../src/main/drivers/registry';
import { chatReducer, initialChat, newConversation } from '../src/renderer/components/agent/agentSessions';
import { streamChatCompletion } from '../src/main/agent/llmClient';

const evidence: BinlogEvidence = {
  connectionId: 'not-for-model-id', toolId: 'not-for-model-tool', file: 'not-for-model-file.00001',
  position: 73634, endPosition: 77233, scope: 'range', scanned: 17, matched: 9,
  counts: { INSERT: 2, UPDATE: 4, DELETE: 1 }, partial: true,
};
const question = '请解释统计，给出下一步只读建议。';
const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

async function localModel(kind: ModelProfile['kind'] = 'openai-compatible', response = 'answer') {
  const payloads: any[] = [];
  let received!: () => void;
  const observed = new Promise<void>(resolve => { received = resolve; });
  const server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8').on('data', chunk => { raw += chunk; });
    req.once('end', () => {
      payloads.push(JSON.parse(raw));
      received();
      if (response === 'silence') return;
      res.setHeader('Content-Type', 'text/event-stream');
      const delta = response === 'tool' ? {
        tool_calls: [{ index: 0, id: 't', function: { name: 'sql_get_schema', arguments: '{}' } }],
      } : { content: '只读建议' };
      const output = kind === 'anthropic'
        ? { type: 'content_block_delta', delta: { type: 'text_delta', text: '只读建议' } }
        : { choices: [{ delta }] };
      const bytes = Buffer.from('data: ' + JSON.stringify(output) + '\n\n');
      const split = bytes.indexOf('只') + 1;
      if (split > 0) res.write(bytes.subarray(0,split));
      setImmediate(() => res.end(bytes.subarray(split)));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => { server.closeAllConnections(); server.close(); });
  const profile: ModelProfile = { id: 'local', name: 'not-for-model-name', kind,
    baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
    model: 'local-model', apiKey: 'not-for-model-body' };
  const config = { activeProfileId: profile.id, profiles: [profile], offlineMode: true, permissionMode: 'auto' };
  const plugins = vi.fn(() => []);
  const store = {getConnections: vi.fn(() => {throw Error('unexpected workspace access');})};
  const orchestrator = new AgentOrchestrator(store as unknown as AppStore, {} as ConnectionRegistry,
    { getConfig: () => config } as unknown as AgentStore, plugins);
  const request = requestForAnalysis('analysis', profile, evidence, question);
  const send = async (req: AgentRunRequest = request) => {
    const events: AgentStreamEvent[] = [];
    await orchestrator.run(req, event => events.push(event));
    return events;
  };
  return { config, profile, payloads, plugins, send, request, store, observed };
}

describe('Binlog inline evidence and summary-only model calls', () => {
  it('projects only verified scalars even when a server adds fields', () => {
    const stats = binlogStats({ ...evidence, counts: Object.assign({}, evidence.counts, {info: 'raw-sql'}) });
    expect(stats).toEqual({scope: 'range', scanned: 17, matched: 9, counts: evidence.counts, partial: true});
    expect(() => binlogStats({...stats, matched: 6})).toThrow();
    expect(() => binlogStats({...stats, scanned: 8})).toThrow();
    expect(() => binlogStats({...stats, counts: {...stats.counts, DELETE: -1}})).toThrow();
    expect(() => binlogStats({...stats, partial: 'true' as unknown as boolean})).toThrow();
    expect(() => binlogStats({...stats, scope: 'table-secret' as 'page'})).toThrow();
  });

  it.each(['openai-compatible', 'anthropic'] as const)('sends the previewed values to %s and never advertises tools', async kind => {
    const m = await localModel(kind);
    expect(JSON.stringify(m.request)).not.toMatch(/not-for-model|73634|77233/);
    expect((await m.send()).at(-1)).toMatchObject({type:'done',finalText:'只读建议'});
    expect(m.payloads).toHaveLength(1);
    const body = m.payloads[0];
    const texts = analysisMessages(evidence, question);
    expect(body.messages).toEqual(kind === 'anthropic' ? texts.slice(1) : texts);
    if (kind === 'anthropic') expect(body.system).toEqual(texts[0].content);
    expect(body.tools).toBeUndefined();
    expect(body.tool_choice).toBeUndefined();
    expect(JSON.stringify(body)).not.toMatch(/not-for-model|73634|77233/);
    expect(JSON.stringify(body)).toContain('部分');
    expect(m.plugins).not.toHaveBeenCalled();
    expect(m.store.getConnections).not.toHaveBeenCalled();
  });

  it('rejects unexpected history, context and a changed model before sending', async () => {
    const m = await localModel();
    const extra = {role:'user' as const,content:'not-for-model-previous'};
    expect((await m.send({...m.request, messages:[extra,...m.request.messages]})).at(-1)?.type).toBe('error');
    expect((await m.send({...m.request, context:{connectionId:'stale'}})).at(-1)?.type).toBe('error');
    m.config.profiles[0].model='changed-model';
    expect((await m.send()).at(-1)?.type).toBe('error');
    expect(m.payloads).toHaveLength(0);
  });

  it('refuses unsolicited tools even if the model invents them', async () => {
    const m = await localModel('openai-compatible','tool');
    expect((await m.send()).at(-1)?.type).toBe('error');
    expect(m.plugins).not.toHaveBeenCalled();
    expect(m.payloads).toHaveLength(1);
  });

  it.each(['openai-compatible', 'anthropic'] as const)('cleans up a stalled %s request', async kind => {
    const m = await localModel(kind, 'silence');
    await expect(streamChatCompletion({profile:m.profile,messages:[],tools:[],offlineMode:true,timeoutMs:200}))
      .rejects.toThrow(/超时/);
  });

  it('ends a real loopback analysis at its deadline without replacing earlier evidence', async () => {
    const m = await localModel('openai-compatible', 'silence');
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
    try {
      const pending = m.send();
      await m.observed;
      await vi.advanceTimersByTimeAsync(120000);
      const events = await pending;
      expect(events).toEqual([{runId:'analysis',type:'error',message:expect.stringContaining('超时')}]);
      expect(m.payloads).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  it('keeps evidence and failed results isolated when switching targets before and after sending', () => {
    const thread = newConversation('source',undefined,question,{...evidence,connectionRevision:'original',toolRevision:'sha'});
    const drafted = chatReducer(initialChat('blank'),{kind:'new',thread});
    const choose = {kind:'context' as const,context:{connectionId:'other'},id:'other'};
    const switched = chatReducer(drafted,choose);
    expect(switched.threads[0]).toMatchObject({draft:'',messages:[],context:choose.context});
    expect(switched.threads[0].binlog).toBeUndefined();
    expect(switched.threads[1]).toEqual(thread);
    const started = chatReducer(drafted,{kind:'start',runId:'r',userId:'user',assistantId:'ai',at:'now'});
    const error = chatReducer(started,{kind:'stream',event:{runId:'r',type:'error',message:'模型请求超时'}});
    expect(error.threads[0].binlog).toEqual(thread.binlog);
    expect(error.threads[0].messages[1]).toMatchObject({error:'模型请求超时',streaming:false});
    expect(chatReducer(error,choose).threads[1]).toEqual(error.threads[0]);
  });
});

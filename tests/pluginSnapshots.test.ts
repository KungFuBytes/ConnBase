import { afterEach, expect, it, vi } from 'vitest';
import type { ConnectionRegistry } from '../src/main/drivers/registry';
import { PluginSnapshots } from '../src/main/plugins/pluginSnapshots';
import { SnapshotSources } from '../src/main/plugins/snapshotSources';
import type { TableDataResponse } from '../src/shared/types/database';
import type { LocalTool } from '../src/shared/types/localTools';
import type { ScriptRequest } from '../src/shared/types/pluginScript';
import { snapshotTools, type SnapshotRequest } from '../src/shared/types/pluginSnapshot';
import { runtimes } from './fixtures/toolPackage';

const first: LocalTool = {
  id: 'demo.first', version: '1.0.0', author: '甲', name: '文本', description: '', minAppVersion: '2.0.0-beta.4',
  script: 'extension', enabled: true, scriptHash: 'a'.repeat(64), filter: {},
  extension: { runtime: runtimes.quickjs, ui: false, ai: false },
};
const last: LocalTool = { ...first, id: 'demo.last', version: '1.2.0-pre.1', author: '乙', scriptHash: 'b'.repeat(64),
  extension: { ...first.extension!, runtime: runtimes.wasm } };
const pipeline: LocalTool = { ...first, id: 'demo.pipeline', scriptHash: 'c'.repeat(64),
  extension: { ...first.extension!, runtime: { type: 'pipeline', steps: [...runtimes.pipeline.steps] } } };
function ref(tool: LocalTool) {
  return { id: tool.id, version: tool.version, scriptHash: tool.scriptHash! };
}
function setup() {
  const state = {
    session: { config: { id: 'source', name: '测试连接', env: 'prod' } } as ReturnType<ConnectionRegistry['getSession']>,
    owner: {} as object | undefined, schemaOnly: false, tools: [first, last, pipeline],
  };
  const sources = new SnapshotSources({ getSession: () => state.session }, () => state.schemaOnly);
  const table = { database: 'db', schema: 'one', connectionId: 'source', table: 'orders', page: 1, pageSize: 200 };
  const data: TableDataResponse = {
    columns: ['id', 'secret', 'payload'].map((name, i) => ({
      name, type: i === 0 ? 'INTEGER' : "ENUM('confidential')", primaryKey: !i, nullable: false,
      defaultValue: 'private-default', comment: 'private-comment',
    })),
    rows: [{ id: '001', secret: 'private', payload: { nested: 'private' } }, { id: null, secret: 'private-2' }],
    page: 1, pageSize: 200, totalRows: 2, durationMs: 1, executedSql: 'SELECT private FROM private',
  };
  const request: SnapshotRequest = {
    source: sources.grid(table, data).snapshotSource!, kind: 'rows', rows: [1, 0],
    columns: [{ index: 0, rule: 'plain' }, { index: 1, rule: 'mask' }], includeNames: false, tool: ref(first),
  };
  const confirm = vi.fn(async (_detail: string) => true);
  const run = vi.fn(async (req: ScriptRequest) => ({ result: { type: 'text' as const, text: req.text } }));
  const cancel = vi.fn();
  const verify = vi.fn();
  const snapshots = new PluginSnapshots(sources, { run, cancel }, () => state.tools, verify, () => state.owner, confirm);
  return { state, sources, snapshots, data, table, request, run, cancel, verify, confirm };
}

afterEach(() => { vi.useRealTimers(); });

it('only uses host-issued positions, ordered and bound to a frozen page, with no query or connection metadata', async () => {
  const { snapshots, data, request, run, confirm } = setup();
  data.rows[0].id = 'after-read';
  const p = snapshots.preview(request);
  expect(JSON.parse(p.text)).toEqual({ kind: 'rows', columns: ['c1', 'c2'], rows: [[null, '***'], ['001', '***']] });
  expect(p.target).toContain('db / one / orders');
  expect(p.bytes).toBe(Buffer.byteLength(p.text));
  expect(run).not.toHaveBeenCalled();
  const input = p.text;
  request.rows.length = 0;
  request.tool.id = last.id;
  p.text = 'replace';
  await expect(snapshots.run(p.token)).resolves.toEqual({ type: 'text', text: input });
  expect(run.mock.calls[0][0]).toEqual({ ...ref(first), requestId: p.token, text: input });
  expect(confirm.mock.calls[0][0]).not.toMatch(/private|001|SELECT/);
  await expect(snapshots.run(p.token)).rejects.toThrow(/失效/);
  expect(confirm).toHaveBeenCalledTimes(1);
});

it('only exposes the selected schema descriptors and explicitly named columns under schema-only protection', () => {
  const { snapshots, state, request } = setup();
  state.schemaOnly = true;
  expect(() => snapshots.preview(request)).toThrow(/结构保护/);
  const schema = { ...request, kind: 'schema' as const, rows: [] };
  const preview = snapshots.preview(schema);
  expect(JSON.parse(preview.text)).toEqual({ kind: 'schema', columns: [
    { name: 'id', type: 'INTEGER', primaryKey: true, nullable: false },
    { name: 'c2', type: 'ENUM', primaryKey: false, nullable: false },
  ] });
  expect(() => snapshots.preview({ ...schema, rows: [0] })).toThrow();
  expect(() => snapshots.preview({ ...schema, includeNames: true })).toThrow();
});

it('rejects extra inputs, disabled, incompatible and non-isolated tools, invalid rows, cells and exact UTF-8 overflow', () => {
  const { snapshots, sources, state, table, data, request } = setup();
  const program = { ...first, id: 'demo.program', extension: { ...first.extension!, runtime: runtimes.stdio } };
  state.tools.push(program, { ...first, id: 'demo.protocol', extension: { ...first.extension!, runtime: runtimes.protocol } },
    { ...first, id: 'demo.disabled', enabled: false }, { ...first, id: 'demo.new', minAppVersion: '99.0.0' });
  expect(snapshotTools(state.tools)).toEqual([first, last, pipeline]);
  for (const patch of [
    { tool: ref(program) }, { tool: { ...request.tool, scriptHash: 'bad' } }, { source: 'forged' },
    { sql: 'SELECT 1' }, { path: 'ignored' }, { columns: [] }, { columns: [{ index: 2, rule: 'plain' }] },
    { columns: [{ index: 2, rule: 'unknown' }] }, { columns: [request.columns[0], request.columns[0]] },
    { rows: [] }, { rows: [2] }, { rows: [0, 0] }, { rows: [-1] }, { rows: Array(201).fill(0) },
  ]) expect(() => snapshots.preview({ ...request, ...patch } as SnapshotRequest)).toThrow();
  const source = sources.grid(table, { ...data, rows: [{ id: '数'.repeat(22000) }] }).snapshotSource!;
  expect(() => snapshots.preview({ ...request, source, rows: [0] })).toThrow(/64 KiB/);
});

it('pins query results, rejects forged schema and invalidates a manual transaction once it is closed', async () => {
  const { sources, snapshots, state, data, request } = setup();
  let active = true;
  const { results } = sources.query(state.session, 'report', {
    results: [{ ...data, sql: 'private', rowCount: 2 }], totalDurationMs: 1, hasError: false,
  }, () => active);
  request.source = results[0].snapshotSource!;
  expect(() => snapshots.preview({ ...request, kind: 'schema', rows: [] })).toThrow();
  const p = snapshots.preview(request);
  expect(p.target).toContain('report');
  active = false;
  await expect(snapshots.run(p.token)).rejects.toThrow(/失效/);
});

it.each(['session', 'owner', 'member', 'disabled', 'privacy', 'revoke', 'lock', 'cancel', 'package'])(
  'rechecks %s during native confirmation, consumes the token even on failure', async change => {
    const { sources, state, snapshots, request, run, confirm, verify } = setup();
    const p = snapshots.preview({ ...request, tool: ref(pipeline) });
    expect(p.recipients).toHaveLength(3);
    confirm.mockImplementation(async () => {
      if (change === 'session') state.session = { ...state.session };
      if (change === 'owner') state.owner = {};
      if (change === 'member') state.tools[1] = { ...last, scriptHash: 'e'.repeat(64) };
      if (change === 'disabled') state.tools[0] = { ...first, enabled: false };
      if (change === 'privacy') state.schemaOnly = true;
      if (change === 'revoke') snapshots.revoke(p.token);
      if (change === 'lock') sources.clear();
      if (change === 'package') verify.mockImplementation(() => { throw Error('tampered'); });
      return change !== 'cancel';
    });
    await expect(snapshots.run(p.token)).rejects.toThrow();
    await expect(snapshots.run(p.token)).rejects.toThrow(/失效/);
    expect(run).not.toHaveBeenCalled();
  });

it('revokes a running request, suppresses late results and does not replay superseded or expired grants', async () => {
  vi.useFakeTimers();
  const { sources, snapshots, request, run, cancel } = setup();
  const old = snapshots.preview(request);
  const active = snapshots.preview(request);
  await expect(snapshots.run(old.token)).rejects.toThrow();
  run.mockImplementationOnce(async () => {
    snapshots.revoke(active.token);
    return { result: { type: 'text', text: 'late' } };
  });
  await expect(snapshots.run(active.token)).rejects.toThrow(/失效/);
  expect(cancel).toHaveBeenCalledWith(active.token);
  const expired = snapshots.preview(request);
  vi.advanceTimersByTime(91_000);
  await expect(snapshots.run(expired.token)).rejects.toThrow(/失效/);
  sources.clear('other');
  snapshots.preview(request);
  vi.advanceTimersByTime(510_000);
  expect(() => snapshots.preview(request)).toThrow(/失效/);
});

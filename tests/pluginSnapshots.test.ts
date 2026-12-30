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

it('pins the approved result view and never sends preview data to an undeclared or workbench slot',async()=>{
  const {state,snapshots,request,confirm,run}=setup();
  const views=[{id:'a',slot:'result' as const,label:'A'},{id:'b',slot:'result' as const,label:'B'},
    {id:'c',slot:'workbench' as const,label:'C'}];
  state.tools=[{...first,extension:{runtime:{...runtimes.quickjs,views},ui:false,ai:false}}];
  for(const resultViewId of ['','c','unknown'])expect(()=>snapshots.preview({...request,resultViewId})).toThrow();
  const selected={...request,resultViewId:'b'};
  const pending=snapshots.preview(selected);
  selected.resultViewId='a';
  await snapshots.run(pending.token);
  expect(confirm.mock.calls[0][0]).toContain('B · b');
  expect(run).toHaveBeenCalledWith(expect.objectContaining({text:pending.text}),expect.any(Function),{slot:'result',id:'b'});
  await expect(snapshots.run(pending.token)).rejects.toThrow();
});

function taskFixture() {
  const f=setup();
  const views=[{id:'report',slot:'task' as const,label:'任务摘要',source:first.id,output:'json' as const},
    {id:'wrong',slot:'task' as const,label:'其他任务',source:'demo.other',output:'json' as const}];
  f.state.tools=[first,{...last,extension:{runtime:{...runtimes.wasm,views},ui:false,ai:false}}];
  const result={type:'json' as const,value:{count:3}};
  const grant={valid:true};
  const source=f.snapshots.tasks.capture(ref(first),result,()=>{if(!grant.valid)throw Error('已撤销');})!;
  return {...f,grant,result,input:{source,tool:ref(last),viewId:'report'}};
}

it('previews only a frozen task output and pins the receiver, without allowing renderer-supplied data',async()=>{
  const {snapshots,run,result,input,confirm}=taskFixture();
  expect(input.source).toBeTruthy();
  result.value.count=8;
  for(const invalid of [{...input,source:'unknown'},{...input,viewId:'wrong'},{...input,text:'fake'},
    {...input,tool:ref(first)}])expect(()=>snapshots.previewTask(invalid)).toThrow();
  expect(snapshots.tasks.capture(ref(first),{type:'text',text:'x'},()=>{})).toBeUndefined();
  expect(snapshots.tasks.capture(ref(first),{type:'json',value:'x'.repeat(65536)},()=>{})).toBeUndefined();
  const preview=snapshots.previewTask(input);
  expect(JSON.parse(preview.text)).toEqual({kind:'task',source:first.id,result:{type:'json',value:{count:3}}});
  expect(run).not.toHaveBeenCalled();
  input.viewId='wrong';
  await snapshots.run(preview.token);
  const message=confirm.mock.calls[0][0];
  for(const name of [first.id,last.id,'任务摘要','report'])expect(message).toContain(name);
  expect(message).not.toContain('count');
  expect(run).toHaveBeenCalledWith({...ref(last),requestId:preview.token,text:preview.text},
    expect.any(Function),{slot:'task',id:'report'});
  await expect(snapshots.run(preview.token)).rejects.toThrow();
});

it('bounds task sources per workspace and discards an evicted preview without affecting the latest',async()=>{
  const {snapshots,input,result,run}=taskFixture();
  const firstPreview=snapshots.previewTask(input);
  const recent=Array.from({length:32},()=>snapshots.tasks.capture(ref(first),result,()=>{})!);
  await expect(snapshots.run(firstPreview.token)).rejects.toThrow();
  expect(()=>snapshots.previewTask(input)).toThrow();
  const newest=snapshots.previewTask({...input,source:recent[31]});
  snapshots.tasks.forget(recent[0]);
  snapshots.invalidate();
  await snapshots.run(newest.token);
  expect(run).toHaveBeenCalledTimes(1);
});

it('rejects expired tasks, denial, lost grants, changed recipients and other windows',async()=>{
  for(const reason of ['denial','revoke','source','target','owner','close','lock','timeout']){
    vi.useFakeTimers();
    const {snapshots,state,grant,input,confirm,run}=taskFixture();
    const preview=snapshots.previewTask(input);
    if(reason==='denial')confirm.mockResolvedValueOnce(false);
    if(reason==='revoke')confirm.mockImplementationOnce(async()=>{grant.valid=false;return true;});
    if(reason==='source')state.tools[0]={...first,enabled:false};
    if(reason==='target')state.tools[1]={...state.tools[1],scriptHash:'e'.repeat(64)};
    if(reason==='owner')state.owner={};
    if(reason==='close')snapshots.tasks.forget(input.source);
    if(reason==='lock')snapshots.tasks.clear();
    if(reason==='timeout')vi.advanceTimersByTime(91_000);
    await expect(snapshots.run(preview.token)).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
    vi.useRealTimers();
  }
});

it('cancels in-flight task views on revoke and discards late output',async()=>{
  const {snapshots,grant,run,cancel,input}=taskFixture();
  const preview=snapshots.previewTask(input);
  run.mockImplementationOnce(async()=>{
    grant.valid=false;
    snapshots.invalidate();
    return {result:{type:'text',text:'late'}};
  });
  await expect(snapshots.run(preview.token)).rejects.toThrow();
  expect(cancel).toHaveBeenCalledWith(preview.token);
  grant.valid=true;
  expect(()=>snapshots.previewTask(input)).toThrow();
});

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

function queryFixture() {
  const f=setup();
  const events:string[]=[];
  let sql='SELECT c1 FROM current_table WHERE c1 IS NOT NULL ORDER BY c1 DESC LIMIT 2';
  let revision='d'.repeat(64);
  const inspect=vi.fn(async(_scope:unknown,visit:(s:unknown)=>Promise<void>)=>{
    events.push('inspect');
    await visit({inspect:async()=>({identity:'a'.repeat(64),revision,addableColumns:[],addableIndexes:[],
      structure:{database:'db',schema:'one',table:'orders',columns:f.data.columns,indexes:[],foreignKeys:[]}})});
  });
  const stream=vi.fn(async(req:{sql:string;fields:string[];database:string},
      push:(rows:Record<string,unknown>[])=>Promise<void>,_signal:AbortSignal)=>{
    events.push('read');
    await push([{id:40},{id:11}]);
  });
  Object.assign(f.state.session.config,{type:'postgresql',password:'secret-pw'});
  Object.assign(f.state.session,{adapter:{kind:'sql',capabilities:{'sql.schema-session':inspect,'sql.stream-rows':stream}}});
  const source=f.sources.grid(f.table,f.data).snapshotSource!;
  const request={source,tool:ref(first),columns:[0],limit:10};
  const run=vi.fn(async(req:ScriptRequest)=>{
    const input=JSON.parse(req.text);
    events.push(input.phase);
    if(input.phase==='plan') return {result:{type:'json' as const,value:{queryData:sql}}};
    return {result:{type:'text' as const,text:JSON.stringify(input)}};
  });
  const confirm=vi.fn(async(_detail:string)=>{events.push('confirm');return true;});
  const host=new PluginSnapshots(f.sources,{run,cancel:f.cancel},()=>f.state.tools,f.verify,()=>f.state.owner,confirm);
  return {...f,host,request,events,run,confirm,stream,inspect,plan:(s:string)=>{sql=s;},drift:()=>{revision='b'.repeat(64);}};
}

it('queries only the approved live table, one statement, aliases only and no credentials or frozen rows',async()=>{
  const f=queryFixture();
  const p=await f.host.previewQuery(f.request);
  expect(f.events).toEqual(['plan']);
  expect(JSON.parse(f.run.mock.calls[0][0].text)).toEqual({kind:'queryData',phase:'plan',columns:['c1'],maxRows:10});
  expect(p.text).toBe('SELECT "id" FROM "one"."orders" WHERE "id" IS NOT NULL ORDER BY "id" DESC LIMIT 2');
  expect(p.target).toContain('测试连接');
  expect(p.target).not.toContain('第 1 页');
  expect(p.rowCount).toBe(2);
  const result=await f.host.run(p.token);
  expect(f.confirm.mock.calls[0][0]).toContain(p.text);
  expect(f.stream.mock.calls[0][0]).toMatchObject({sql:p.text,fields:['id'],database:'db'});
  expect(f.events).toEqual(['plan','confirm','inspect','read','inspect','result']);
  expect(result).toEqual({type:'text',text:JSON.stringify({kind:'queryData',phase:'result',columns:['c1'],rows:[[40],[11]]})});
  expect(JSON.stringify(f.run.mock.calls.map(([req])=>req.text))).not.toMatch(/orders|secret|private|001|source|password/);
  await expect(f.host.run(p.token)).rejects.toThrow();
  expect(f.stream).toHaveBeenCalledOnce();
  f.sources.clear();
});

it('refuses out-of-scope queries, oversized limits, filtered grids and invalid tools before database access',async()=>{
  const f=queryFixture();
  for(const sql of ['SELECT c2 FROM current_table LIMIT 1','SELECT c1 FROM inventory LIMIT 1',
    'SELECT c1 FROM current_table LIMIT 11','SELECT * FROM current_table LIMIT 1',
    'SELECT c1 FROM current_table LIMIT 2; SELECT c1 FROM current_table LIMIT 2',
    'SELECT c1 FROM current_table ORDER BY c2 DESC LIMIT 1','SELECT c1,c1 FROM current_table LIMIT 2',
    'SELECT c1 FROM current_table WHERE c2 IS NULL LIMIT 1','SELECT c1 FROM current_table LIMIT 0']) {
    f.plan(sql);
    await expect(f.host.previewQuery(f.request)).rejects.toThrow();
  }
  const filtered=f.sources.grid({...f.table,whereClause:'id=1'},f.data).snapshotSource!;
  f.plan('SELECT c1 FROM current_table LIMIT 1');
  for(const patch of [{columns:[]},{limit:201},{columns:[0,0]},{source:filtered},{source:'missing'},
    {tool:ref(pipeline)},{database:'other'},{connectionId:'other'}]) {
    await expect(f.host.previewQuery({...f.request,...patch})).rejects.toThrow();
  }
  expect(f.confirm).not.toHaveBeenCalled();
  expect(f.inspect).not.toHaveBeenCalled();
  expect(f.stream).not.toHaveBeenCalled();
  f.sources.clear();
});

it('cancels pending and in-flight queries on denial, revocation, expiry, lock and session change',async()=>{
  const f=queryFixture();
  const preview=()=>f.host.previewQuery(f.request);
  f.confirm.mockResolvedValueOnce(false);
  await expect(f.host.run((await preview()).token)).rejects.toThrow(/取消/);
  for (const invalidate of ['revoke','connection','schemaOnly','plugin'] as const) {
    const pending=await preview();
    const before={...f.state};
    if (invalidate==='revoke') f.host.revoke(pending.token);
    if (invalidate==='connection') f.state.session={...f.state.session};
    if (invalidate==='schemaOnly') f.state.schemaOnly=true;
    if (invalidate==='plugin') f.state.tools=[last];
    f.host.invalidate();
    Object.assign(f.state,before);
    await expect(f.host.run(pending.token)).rejects.toThrow();
  }
  expect(f.stream).not.toHaveBeenCalled();
  const issued=await preview();
  f.stream.mockImplementationOnce(async(_req,push,signal)=>{
    f.host.revoke(issued.token);
    expect(signal.aborted).toBe(true);
    await push([{id:12}]);
  });
  await expect(f.host.run(issued.token)).rejects.toThrow();
  expect(f.stream.mock.calls[0][2].aborted).toBe(true);
  expect(f.events).not.toContain('result');
  vi.useFakeTimers();
  const late=await preview();
  vi.advanceTimersByTime(90001);
  await expect(f.host.run(late.token)).rejects.toThrow();
  f.sources.clear();
});

it('discards results after schema drift, malformed values, extra columns, truncation or excessive output',async()=>{
  const f=queryFixture();
  for(const rows of [[{id:1,other:2}],[{id:1},{id:2},{id:3}],[{id:2**60}],[{id:'价'.repeat(30000)}],[{id:{}}]]) {
    f.stream.mockImplementationOnce(async(_req,push)=>push(rows));
    await expect(f.host.run((await f.host.previewQuery(f.request)).token)).rejects.toThrow();
  }
  f.stream.mockImplementationOnce(async(_req,push)=>{await push([{id:9}]); f.drift();});
  await expect(f.host.run((await f.host.previewQuery(f.request)).token)).rejects.toThrow();
  expect(f.events).not.toContain('result');
  f.sources.clear();
});

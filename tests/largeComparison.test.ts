import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { strFromU8, unzipSync } from 'fflate';
import { EventEmitter } from 'node:events';
import { readFile, stat, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { WebContents } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import type { SqlPush } from '../sdk/adapter';
import type { ConnectionRegistry } from '../src/main/drivers/registry';
import { LargeComparisons } from '../plugins/workbenches/data/src/main/io/comparisonReports';
import { ComparisonSpool } from '../plugins/workbenches/data/src/main/io/comparisonSpool';
import { IoJobs } from '../src/main/io/jobs';
import type { LargeComparisonRequest } from '../src/shared/types/rowComparison';

const row = (id: number | string, val: unknown = 'v', tenant = 'x') => ({ id, tenant, val });
const left = { connectionId: 'test', database: 'memory', table: 'a' };
const right = { ...left, table: 'b' };
const owner = () => Object.assign(new EventEmitter(), { isDestroyed: () => false, send() {} }) as unknown as WebContents;
const compare = { requestId: randomUUID(), action: 'compare', left, right, mapping:{kind:'names'}, match:{kind:'primary'}, ignored: [] as string[] } as const;

function fixture(a = [row(1)], b = [row(2)]) {
  const sender = owner();
  const columns = ['id', 'tenant', 'val'].map(name => ({ name, primaryKey: name !== 'val', type: 'TEXT' }));
  const jobs = new IoJobs();
  const progress = vi.fn();
  sender.send = progress;
  const stream = vi.fn(async ({ sql }: { sql: string }, push: SqlPush) => {
    const data = sql.includes('"a"') ? a : b;
    for (let i = 0; i < data.length; i += 128) await push(data.slice(i, i + 128));
  });
  const getTableStructure = vi.fn(async (database: string, table: string) => ({ database, table, columns, schema: 'public' }));
  const result = (count: number) => ({ results: [{ rows: [{ cb_count: count }], rowCount: 1 }] });
  const executeQuery = vi.fn(async (sql: string) => result(sql.includes('"a"') ? a.length : b.length));
  const adapter = { capabilities: { 'sql.stream-rows': stream }, executeQuery, getTableStructure };
  const registry = {
    getSqlAdapter: vi.fn(() => adapter),
    getSession: () => ({ config: { type: 'postgresql' } }),
  };
  const save = vi.fn(async (_format: 'json'|'xlsx'): Promise<string|undefined> => undefined);
  const service = new LargeComparisons(registry as unknown as ConnectionRegistry, save);
  const run = (req: LargeComparisonRequest, window = sender) =>
    jobs.run(window, req.requestId, job => service.run(window, req, job, () => {}));
  async function report(ignored: string[] = []) {
    const summary = await run({ ...compare, ignored });
    if (summary.kind !== 'report') throw Error('missing report');
    const { token } = summary;
    const page = { action: 'page', token, filter: 'differences', query: '', page: 1, requestId: randomUUID() } as const;
    return { summary, page, release: () => run({ action: 'release', token, requestId: randomUUID() }) };
  }
  return { sender, report, run, stream, executeQuery, result, registry, getTableStructure, jobs, progress, save };
}

describe('大表全量对比', () => {
  it('按完整双向字段映射匹配复合主键，右表物理名在左方恰好是另一列',async()=>{
    const data = [{shop:'x',target_id:1,id:'after'},{shop:'x',target_id:3,id:'only-right'}];
    const f = fixture([row(1,'before'),row(2,'only-left')],data as unknown as ReturnType<typeof row>[]);
    f.getTableStructure.mockImplementation(async (database,table)=>({
      database,table,schema:'public',columns:(table==='a'?['id','tenant','val']:['shop','id','target_id'])
        .map(name=>({name,type:'TEXT',primaryKey:table==='a'?name!=='val':name!=='id'})),
    }));
    const request = {action:'mapping',requestId:randomUUID(),left,right} as const;
    const choices=await f.run(request);
    if (choices.kind!=='mapping') throw Error('no mapping');
    expect(choices.right.map(c=>c.name)).toEqual(['shop','id','target_id']);
    expect(f.executeQuery).not.toHaveBeenCalled();
    const pairs=[{left:'id',right:'target_id'},{left:'tenant',right:'shop'},{left:'val',right:'id'}];
    const mapping={kind:'pairs' as const,key:'primary' as const,stamp:choices.stamp,pairs};
    const report=await f.run({...compare,mapping});
    if (report.kind!=='report') throw Error('no report');
    const {token}=report;
    const dir=await mkdtemp(join(tmpdir(),'column-pair-'));
    try {
      expect(report).toMatchObject({mapping,keys:['id','tenant'],fields:['val'],counts:{left:1,right:1,changed:1,same:0}});
      expect(await f.run(request)).toEqual(choices);
      const view={requestId:randomUUID(),filter:'differences' as const,token,query:''};
      const page=await f.run({...view,action:'page',page:1});
      if(page.kind!=='page') throw Error();
      expect(page.rows[1].key).toEqual({id:3,tenant:'x'});
      expect(page.rows[1].right).toEqual(row(3,'only-right'));
      expect(page.rows[2].different).toEqual(['val']);
      expect(page.rows[2].right).toEqual(row(1,'after'));
      const json=join(dir,'report.json');
      f.save.mockResolvedValueOnce(json);
      await f.run({...view,action:'export',format:'json'});
      const out=JSON.parse(await readFile(json,'utf8'));
      expect(out.scope.mapping).toEqual({kind:'pairs',key:'primary',pairs});
      expect(out.scope.mapping).not.toHaveProperty('stamp');
      expect(out.differences[2].right).toEqual(row(1,'after'));
    } finally {
      await f.run({action:'release',requestId:randomUUID(),token});
      await rm(dir,{recursive:true,force:true});
    }
  });

  it('拒绝遗漏或过期的映射、列复用、类型漂移、跨表套用、主键与普通列混配',async()=>{
    const f=fixture();
    const request={action:'mapping',requestId:randomUUID(),left,right} as const;
    const choices=await f.run(request);
    if(choices.kind!=='mapping') throw Error();
    const pairs=choices.left.map(c=>({left:c.name,right:c.name}));
    const base={kind:'pairs',key:'primary',stamp:choices.stamp,pairs} as const;
    const {mapping:_,...legacy}=compare;
    for(const action of ['keys','fields','compare']) {
      const {match,ignored,...source}=legacy;
      const req={...source,action,...(action!=='keys'&&{match}),...(action==='compare'&&{ignored})};
      await expect(f.run(req as never)).rejects.toThrow(/映射/);
    }
    for(const mapping of [
      {},null,{kind:'names',pairs}, {...base,stamp:'stale'},{...base,key:'unique'},{...base,sql:'ignore'},
      {...base,pairs:pairs.slice(1)}, {...base,pairs:[...pairs].reverse()},
      {...base,pairs:pairs.map(p=>({...p,right:'id'}))},
      {...base,pairs:pairs.map((p,i)=>({...p,right:pairs[2-i].right}))},
      {...base,pairs:pairs.map(p=>({...p,other:'injected'}))},
    ]) await expect(f.run({...compare,mapping} as never)).rejects.toThrow(/映射/);
    await expect(f.run({...compare,mapping:base,right:{...right,table:'another'}})).rejects.toThrow(/映射/);
    f.getTableStructure.mockResolvedValueOnce({...left,schema:'public',columns:choices.left.map(c=>({...c,type:'INT'}))});
    await expect(f.run({...compare,mapping:base})).rejects.toThrow(/映射/);
    const other=fixture();
    await expect(other.run({...compare,mapping:base})).rejects.toThrow(/映射/);
    expect(f.stream).not.toHaveBeenCalled();
    expect(f.executeQuery).not.toHaveBeenCalled();
  });
  it('按当前匹配方式只列出可忽略的普通列，拒绝缺省、键列、未知、重复和无效输入', async () => {
    const f = fixture();
    const { ignored: _, ...old } = compare;
    const fields = { ...old, action: 'fields' } as const;
    await expect(f.run(fields)).resolves.toEqual({kind:'fields', fields:['val']});
    await expect(f.run({ ...fields, ignored: [] } as never)).rejects.toThrow();
    await expect(f.run(old as never)).rejects.toThrow(/忽略/);
    for (const ignored of [['id'], ['tenant'], ['val', 'val'], ['unknown'], ['VAL'], [null], 'val', {}, null]) {
      await expect(f.run({ ...compare, ignored } as never)).rejects.toThrow(/忽略/);
    }
    expect(f.stream).not.toHaveBeenCalled();
    expect(f.executeQuery).not.toHaveBeenCalled();
  });

  it('只比较存在性，忽略值不进入搜索、页面和两种导出，查看可选字段不销毁报告', async () => {
    const marker = 'omitted-private-value';
    const f = fixture([row(1, marker), row(2, marker)], [row(1, 'other'), row(3, marker)]);
    const root = await mkdtemp(join(tmpdir(), 'cb-omit-'));
    const {summary, page, release} = await f.report(['val']);
    try {
      expect(summary).toMatchObject({counts:{left:1,right:1,same:1,changed:0}, fields:[], ignored:['val'], excluded:[]});
      await f.run({ action:'fields', left, right, requestId:randomUUID(), match:{kind:'primary'},mapping:{kind:'names'} });
      await expect(f.run({...page,query:marker})).resolves.toMatchObject({matched:0,rows:[]});
      const result = await f.run(page);
      expect(result).toMatchObject({matched:2, rows:[{left:{id:2,tenant:'x'}},{right:{id:3,tenant:'x'}}]});
      expect(JSON.stringify(result)).not.toContain(marker);
      for (const format of ['json','xlsx'] as const) {
        const path = join(root,'diff.'+format);
        f.save.mockResolvedValueOnce(path);
        await expect(f.run({ action:'export',token:summary.token,filter:'differences',query:'',format,
          requestId:randomUUID() })).resolves.toEqual({kind:'export',format,rows:2});
        const buf = await readFile(path);
        if (format === 'json') {
          expect(JSON.parse(buf.toString()).scope).toMatchObject({ignored:['val'],fields:[],excluded:[]});
          expect(buf.toString()).not.toContain(marker);
        } else {
          const sheets = unzipSync(buf);
          expect(strFromU8(sheets['xl/worksheets/sheet1.xml'])).toContain('仅匹配键');
          expect(strFromU8(sheets['xl/worksheets/sheet2.xml'])).toContain('忽略列');
          for (const content of Object.values(sheets)) expect(strFromU8(content)).not.toContain(marker);
        }
      }
    } finally {
      await release();
      await rm(root,{recursive:true,force:true});
    }
  });

  it('全量筛选的 Excel 导出跨页、拒绝无格式请求且不覆盖失败的文件', async () => {
    const root = await mkdtemp(join(tmpdir(),'cb-compare-xlsx-'));
    const path = join(root,'差异.xlsx');
    const ids = Array.from({length:69},(_,i)=>String(i).padStart(5,'0'));
    const f = fixture(ids.map(k=>row(k,'=1+1')),ids.map(k=>row(k,k==='00001'?'z'.repeat(32768):'中文')));
    const {summary,release} = await f.report();
    const req = {action:'export' as const,requestId:randomUUID(),token:summary.token,filter:'differences' as const,query:'中文'};
    try {
      f.save.mockResolvedValue(path);
      await expect(f.run(req as never)).rejects.toThrow(/格式/);
      expect(f.save).not.toHaveBeenCalled();
      const exportRows = (query:string)=>f.run({...req,query,format:'xlsx'});
      f.save.mockResolvedValueOnce(path+'.json');
      await expect(exportRows(req.query)).rejects.toThrow(/Excel|xlsx/);
      await writeFile(path,'original');
      await expect(exportRows('')).rejects.toThrow(/Excel|单元格/);
      expect(await readFile(path,'utf8')).toBe('original');
      expect(await readdir(root)).toEqual(['差异.xlsx']);
      expect(await exportRows(req.query)).toEqual({kind:'export',format:'xlsx',rows:68});
      expect(f.save).toHaveBeenLastCalledWith('xlsx');
      const files=unzipSync(await readFile(path));
      const xml=strFromU8(files['xl/worksheets/sheet1.xml']);
      expect(xml.match(/<row\b/g)).toHaveLength(69);
      expect(xml).toContain('00068');
      expect(xml).not.toMatch(/<f[ >]|00001[^0-9]/);
      expect(xml.match(/=1\+1/g)).toHaveLength(68);
      expect(strFromU8(files['xl/worksheets/sheet2.xml'])).not.toContain('中文');
    } finally {
      await release();
      await rm(root,{recursive:true,force:true});
    }
  });

  it('按完整的带类型复合主键比较，保持 NULL、空文本、二进制和数值语义', async () => {
    const f = fixture(
      [row(1), row(1, null, 'y'), row(2, new Uint8Array([1, 2])), row('3'), row(4, false)],
      [row(4, 'false'), row(3), row(2, new Uint8Array([1, 2])), row(1, '', 'y'), row(1)]);
    const { summary, page, release } = await f.report();
    try {
      expect(summary.counts).toEqual({ left: 1, right: 1, same: 2, changed: 2 });
      expect(f.stream.mock.calls.map(([req]) => req.sql)).toEqual([
        'SELECT "id", "tenant", "val" FROM "public"."a"', 'SELECT "id", "tenant", "val" FROM "public"."b"',
      ]);
      expect(f.executeQuery.mock.calls.every(([sql]) => sql.startsWith('SELECT COUNT(*)'))).toBe(true);
      expect(await f.run({ ...page, filter: 'changed', query: 'NULL' })).toMatchObject({
        kind: 'page', matched: 1, rows: [{ key: { id: 1, tenant: 'y' }, left: { val: null }, right: { val: '' } }],
      });
    } finally { await release(); }
    await expect(f.run(page)).rejects.toThrow(/过期/);
    expect(f.sender.listenerCount('destroyed')).toBe(0);
  });

  it('拒绝不可信对象名、任意 SQL、重复表和超过行数上限的请求', async () => {
    const f = fixture();
    await expect(f.run({ ...compare, right: { ...right, table: 'x; DELETE FROM t' } })).rejects.toThrow();
    await expect(f.run({ ...compare, sql: 'SELECT *' } as LargeComparisonRequest)).rejects.toThrow();
    await expect(f.run({ ...compare, right: left })).rejects.toThrow();
    expect(f.executeQuery).not.toHaveBeenCalled();
    f.executeQuery.mockResolvedValueOnce(f.result(1_000_001));
    await expect(f.run(compare)).rejects.toThrow(/100 万行/);
    expect(f.stream).not.toHaveBeenCalled();
  });

  it('流截断、额外行、两侧重复主键、缺失列、数值越界和单行过宽均不发布统计', async () => {
    for (const rows of [[row(1), row(1)], [row(Number.MAX_SAFE_INTEGER + 1)], [row(' ')],
      [row(2, 'x'.repeat(65536))], [{ id: 2, tenant: 'b' } as ReturnType<typeof row>]]) {
      for (const f of [fixture(rows, []), fixture([], rows)]) {
        await expect(f.run(compare)).rejects.toThrow();
        expect(f.sender.listenerCount('did-navigate')).toBe(0);
      }
    }
    for (const n of [0, 2]) {
      const f = fixture();
      f.executeQuery.mockResolvedValueOnce(f.result(n));
      await expect(f.run(compare)).rejects.toThrow(/不完整/);
    }
  });

  it('复核两侧行数与结构；结束前行数或结构变化时丢弃差异', async () => {
    const f = fixture();
    f.executeQuery.mockResolvedValueOnce(f.result(1)).mockResolvedValueOnce(f.result(1))
      .mockResolvedValueOnce(f.result(1)).mockResolvedValueOnce(f.result(0));
    await expect(f.run(compare)).rejects.toThrow(/变化/);
    const g = fixture();
    g.stream.mockImplementationOnce(async (_, push) => {
      await push([row(1)]);
      g.getTableStructure.mockResolvedValueOnce({ ...left, schema: 'public', columns: [{ name: 'other', primaryKey: true, type: 'INT' }] });
    });
    await expect(g.run(compare)).rejects.toThrow(/变化/);
  });

  it('窗口隔离，拒绝过期令牌，连接替换后不可访问或导出', async () => {
    const f = fixture();
    const { page, release } = await f.report();
    try {
      await expect(f.run(page, owner())).rejects.toThrow(/过期/);
      await expect(f.run({ ...page, token: 'another' })).rejects.toThrow(/过期/);
      await expect(f.run({ ...page, query: 'z'.repeat(201) })).rejects.toThrow();
      await expect(f.run({ ...page, page: 2 })).rejects.toThrow();
      f.registry.getSqlAdapter.mockImplementation(() => ({ ...f.registry.getSqlAdapter.mock.results[0].value }));
      await expect(f.run({ ...page, action: 'export',format:'json' })).rejects.toThrow(/变化/);
      expect(f.save).not.toHaveBeenCalled();
    } finally { await release(); }
  });

  it('取消中止读取、分区核对或筛选，当前请求不发布半份结果', async () => {
    for (const index of [0, 1, 2, 3]) {
      const f = fixture();
      f.progress.mockImplementation((_channel, { requestId, tableIndex, rows }) => {
        if (index === tableIndex && rows) f.jobs.cancel(f.sender, requestId);
      });
      if (index === 3) {
        const { page, release } = await f.report();
        try { await expect(f.run({ ...page, query: 'v' })).rejects.toThrow(/取消/); }
        finally { await release(); }
      } else await expect(f.run(compare)).rejects.toThrow(/取消/);
      expect(f.sender.listenerCount('destroyed')).toBe(0);
    }
  });

  it('空表统计为零，导航立即撤销仍保留在窗口中的令牌', async () => {
    const f = fixture([], []);
    const { page, summary } = await f.report();
    expect(summary.counts).toEqual({ same: 0, left: 0, right: 0, changed: 0 });
    expect(await f.run(page)).toMatchObject({ matched: 0, rows: [] });
    (f.sender as unknown as EventEmitter).emit('did-navigate');
    await expect(f.run(page)).rejects.toThrow(/过期/);
    expect(f.sender.listenerCount('destroyed')).toBe(0);
  });

  it('分区跨块筛选可分页，临时块不含明文，截断时拒绝读取，释放时删除', async () => {
    const spool = await ComparisonSpool.create<{ val: string }>(1024 * 1024);
    const dir = (spool as unknown as { dir: string }).dir;
    const file = join(dir, 'blocks');
    try {
      const marker = 'unpublished-test-value';
      for (let i = 0; i < 800; i++) await spool.append(1, { val: marker + i });
      await spool.flush();
      const raw = await readFile(file);
      expect(raw.includes(marker)).toBe(false);
      const mask = Uint8Array.from({ length: 800 }, (_, i) => i % 2);
      const selected = [];
      for await (const batch of spool.blocks(1, 254, 4, mask)) selected.push(...batch);
      expect(selected.map(r => r.val)).toEqual([509, 511, 513, 515].map(i => marker + i));
      raw[30] ^= 1;
      await writeFile(file, raw);
      await expect(spool.blocks(1).next()).rejects.toThrow();
      raw[30] ^= 1;
      await writeFile(file, raw);
      await truncate(file, raw.length - 1);
      await expect(async () => {
        for await (const batch of spool.blocks(1)) expect(batch.length).toBeGreaterThan(0);
      }).rejects.toThrow(/不完整/);
    } finally { await spool.close(); }
    await expect(stat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

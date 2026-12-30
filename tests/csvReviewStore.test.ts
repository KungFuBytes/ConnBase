import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import { readSheet } from 'read-excel-file/universal-single-thread';
import { afterEach, describe, expect, it } from 'vitest';
import type { ConnectionRegistry } from '../src/main/drivers/registry';
import { CsvReviewError, CsvReviewStore } from '../plugins/workbenches/data/src/main/io/csvReviewStore';
import { csvFileIdentity } from '../plugins/workbenches/data/src/main/io/csvReviewFiles';

type Options = Parameters<typeof CsvReviewStore.create>[0];
const check = () => {};
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture(lines: string[]) {
  const dir = await mkdtemp(join(tmpdir(), 'connbase-csv-store-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'sensitive.csv');
  const csv = 'code,price,note\n' + lines.join('\n') + '\n';
  await writeFile(file, csv);
  const controller = new AbortController();
  const requested: string[] = [];
  const adapter = {
    capabilities: {
      'sql.verified-merge': async () => {},
      'sql.bound-query': async (sql: string, args: string[], _database: string, _signal?: AbortSignal) => {
        requested.push(...args);
        const rows = args.flatMap((sku, cb_slot) => sku === 'absent' ? [] : [{
          cb_slot, sku, price: 10, ...(sql.includes('`note`') && { note: 'old' }),
          ...(sql.includes('`id`') && { id: 'secret-pk-' + sku }),
        }]);
        return { hasError: false, results: [{ sql, rows, rowCount: rows.length }] };
      },
    },
  };
  const options: Options = {
    files:[{file,identity:(await csvFileIdentity(file)).identity,digest:createHash('sha256').update(csv).digest('hex'),total:lines.length}],
    total: lines.length,
    req: { connectionId: 'local', dbType: 'mysql', database: 'test', tableOrCollection: 'products', format: 'csv' },
    registry: { getSqlAdapter: () => adapter, getSession: () => ({ config: { readOnly: false } }) } as unknown as ConnectionRegistry,
    columns: ['id', 'sku', 'price', 'note'].map(name => ({
      name, type: 'text', primaryKey: name === 'id', nullable: false, defaultValue: null,
    })),
    sources: ['code', 'price', 'note'],
    mapping: [{ source: 'code', target: 'sku', conversion: 'preserve' },
      { source: 'price', target: 'price', conversion: 'integer' },
      { source: 'note', target: 'note', conversion: 'text' }],
    match: { kind: 'unique', index: 'by_sku' }, keys: ['sku'], primary: ['id'],
    job: { signal: controller.signal, progress: check }, check,
  };
  const open = async () => {
    const store = await CsvReviewStore.create(options);
    cleanups.push(() => store.close());
    return store;
  };
  return { options, open, adapter, requested, controller };
}

describe('CSV 全文件核对', () => {
  it('marks both ends of a cross-batch duplicate before converting ordinary fields or looking them up', async () => {
    const { open, requested } = await fixture([
      '001,not-an-integer,old', ...Array.from({ length: 127 }, (_, i) => 'key-' + i + ',10,old'),
      '001,20,new', '1,11,old', 'absent,20,new', ',10,old', 'bad,no,old',
    ]);
    const store = await open();
    expect(requested).not.toContain('001');
    expect(requested).toContain('1');
    const duplicates = await store.page('review', 1, 'duplicate', check);
    expect(duplicates).toMatchObject({ total: 133, pageSize: 50, page: 1, token: 'review', filter: 'duplicate',
      counts: { duplicate: 2, changed: 1, unchanged: 127, missing: 1, invalid: 1, unmatched: 1, conflict: 0 } });
    expect(duplicates.rows).toEqual([2, 130].map(position => ({
      position, status: 'duplicate', matchValues: { sku: '001' }, cells: [],
    })));
  });

  it('pages in source order, keeps IDs private and extracts only the chosen changed cells across pages', async () => {
    const { open } = await fixture(['same,10,old', '007,11,"first\nline"',
      ...Array.from({ length: 50 }, (_, i) => 'key-' + i + ',12,new')]);
    const store = await open();
    const first = await store.page('token', 1, 'all', check);
    const last = await store.page('token', 2, 'changed', check);
    expect(first.rows).toHaveLength(50);
    expect(first.rows[1].position).toBe(3);
    expect(first.rows[2].position).toBe(5);
    expect(last.rows).toHaveLength(1);
    expect(last.rows[0].position).toBe(54);
    expect(last.counts.changed).toBe(51);
    expect(last.total).toBe(52);
    expect(JSON.stringify([first, last])).not.toContain('secret-pk');
    expect((await store.page('token', 1, 'invalid', check)).rows).toEqual([]);
    await expect(store.page('token', 2, 'invalid', check)).rejects.toThrow(CsvReviewError);
    const selected = await store.selected([{ position: 54, fields: ['price'] }, { position: 3, fields: ['note'] }], check);
    expect(selected.rows).toEqual([
      { position: 54, status: 'changed', matchValues: { sku: 'key-49' }, cells: [{ field: 'price', original: 10, proposed: 12 }] },
      { position: 3, status: 'changed', matchValues: { sku: '007' }, cells: [{ field: 'note', original: 'old', proposed: 'first\nline' }] },
    ]);
    expect(selected.identities).toEqual(new Map([
      [54, { id: 'secret-pk-key-49' }], [3, { id: 'secret-pk-007' }],
    ]));
    await store.close();
    await expect(store.page('token', 1, 'all', check)).rejects.toThrow(CsvReviewError);
  });

  it('stops if two source keys resolve to the same real primary key in different lookup batches', async () => {
    const { open, adapter } = await fixture(Array.from({ length: 129 }, (_, i) => 'sku' + i + ',20,new'));
    const execute = adapter.capabilities['sql.bound-query'];
    adapter.capabilities['sql.bound-query'] = async (...args) => {
      const result = await execute(...args);
      for (const row of result.results[0].rows) if (row.sku === 'sku128') row.id = 'secret-pk-sku0';
      return result;
    };
    await expect(open()).rejects.toThrow(/主键/);
  });

  it('uses bound keys for primary matching too, refuses substituted keys and signals failed lookups safely', async () => {
    const { options, open, adapter, requested, controller } = await fixture(['007,20,old']);
    options.match = { kind: 'primary' };
    await expect(open()).rejects.toThrow(/主键/);
    expect(requested).toEqual([]);
    options.primary = ['sku'];
    options.columns = options.columns.slice(1).map(c => ({ ...c, primaryKey: c.name === 'sku' }));
    const execute = adapter.capabilities['sql.bound-query'];
    let observed: AbortSignal | undefined;
    adapter.capabilities['sql.bound-query'] = async (...args) => {
      observed = args[3];
      return execute(...args);
    };
    const store = await open();
    expect(observed).toBe(controller.signal);
    expect(requested).toEqual(['007']);
    expect((await store.page('token', 1, 'changed', check)).writeRestriction).toBeUndefined();
    expect((await store.selected([{ position: 2, fields: ['price'] }], check)).identities.get(2)).toEqual({ sku: '007' });
    adapter.capabilities['sql.bound-query'] = async () => { throw Error('sensitive.csv: 007'); };
    const failure = await open().catch(error => error);
    expect(failure).toBeInstanceOf(CsvReviewError);
    expect(failure.message).not.toMatch(/sensitive|007/);
    adapter.capabilities['sql.bound-query'] = async () => {
      controller.abort();
      throw Error('sensitive.csv');
    };
    await expect(open()).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('bounds cached row size and the chosen payload including originals independently of the source size', async () => {
    const { open, adapter } = await fixture(Array.from({ length: 34 }, (_, i) => 'key-' + i + ',12,new'));
    const execute = adapter.capabilities['sql.bound-query'];
    let original = 'x'.repeat(250 * 1024);
    adapter.capabilities['sql.bound-query'] = async (...args) => {
      const result = await execute(...args);
      for (const row of result.results[0].rows) row.note = original;
      return result;
    };
    const store = await open();
    const selection = Array.from({ length: 34 }, (_, i) => ({ position: i + 2, fields: ['note'] }));
    await expect(store.selected(selection, check)).rejects.toThrow(/8 MiB/);
    expect((await store.selected([{ position: 2, fields: ['price'] }], check)).rows[0].cells).toHaveLength(1);
    original = 'x'.repeat(513 * 1024);
    await expect(open().then(() => 'unexpected success')).rejects.toThrow(/512 KiB/);
  });

  it('rejects a forged filter or selection and caps selected rows at 500', async () => {
    const { open } = await fixture(['1,10,old', '2,none,new', ',10,new', 'dup,20,new', 'dup,21,new',
      'absent,10,old', ...Array.from({ length: 501 }, (_, i) => 'key-' + i + ',20,old')]);
    const store = await open();
    const choices = Array.from({ length: 501 }, (_, i) => ({ position: i + 8, fields: ['price'] }));
    expect((await store.selected(choices.slice(0, 500), check)).rows).toHaveLength(500);
    await expect(store.selected(choices, check)).rejects.toThrow(/500/);
    const price = choices[0];
    for (const bad of [[], [price, price], [{ ...price, fields: [] }], [{ ...price, fields: ['note'] }],
      [{ ...price, fields: ['price', 'price'] }], [{ ...price, original: 7 }], [{ ...price, fields: ['id'] }],
      ...[1, 2, 3, 4, 5, 6, 7, 999].map(position => [{ ...price, position }])]) {
      await expect(store.selected(bad, check)).rejects.toThrow(CsvReviewError);
    }
    await expect(store.page('token', 1, ['changed'] as never, check)).rejects.toThrow(CsvReviewError);
    await expect(store.page('token', 1, 'constructor' as never, check)).rejects.toThrow(CsvReviewError);
  });

  it('never permits selection from a read-only review', async () => {
    const { options, open } = await fixture(['001,11,old']);
    options.registry.getSession = () => ({ config: { readOnly: true } }) as never;
    const store = await open();
    const page = await store.page('token', 1, 'changed', check);
    expect(page.writeRestriction).toMatch(/只读/);
    expect(page.rows).toHaveLength(1);
    await expect(store.selected([{ position: 2, fields: ['price'] }], check)).rejects.toThrow(/只读/);
  });

  it('discards pending page reads safely when the owner closes its cache', async () => {
    const { open } = await fixture(['001,11,old']);
    const store = await open();
    const page = store.page('token', 1, 'all', check);
    await Promise.all([expect(page).rejects.toThrow(CsvReviewError), store.close()]);
  });

  it('checks the preview digest before sending keys and rejects file drift during the lookup pass', async () => {
    const { options, open, adapter, requested } = await fixture(['001,11,old']);
    const { digest } = options.files[0];
    options.total = 100001;
    await expect(open()).rejects.toThrow(/100,000/);
    options.total = 1;
    options.files[0].digest = '0'.repeat(64);
    await expect(open()).rejects.toThrow(/文件已变化/);
    expect(requested).toEqual([]);
    options.files[0].digest = digest;
    const execute = adapter.capabilities['sql.bound-query'];
    adapter.capabilities['sql.bound-query'] = async (...args) => {
      await writeFile(options.files[0].file, 'code,price,note\n001,15,changed\n');
      return execute(...args);
    };
    await expect(open()).rejects.toThrow(/文件已变化/);
    expect(requested).toEqual(['001']);
  });

  it('rejects malformed pagination and unexpected payloads nested in the field selection', async () => {
    const { open } = await fixture(['001,11,old']);
    const store = await open();
    await expect(store.page('token', 1n as never, 'all', check)).rejects.toThrow(CsvReviewError);
    const fields = Object.assign(['price'], { proposed: 500 });
    await expect(store.selected([{ position: 2, fields }], check)).rejects.toThrow(CsvReviewError);
  });
});

describe('CSV 核对 Excel 导出', () => {
  it('writes all pages of the selected filter from the cache and marks only the checked fields', async () => {
    const { options, open, requested } = await fixture(['omitted-row,10,old',
      ...Array.from({ length: 50 }, (_, i) => 'p' + i + ',12,old'), '007,12,=3+4']);
    const store = await open();
    const count = requested.length;
    await rm(options.files[0].file);
    const progress: number[][] = [];
    const result = await store.workbook('changed', [{ position: 53, fields: ['note'] }],
      check, (done, total) => progress.push([done, total]));
    expect(result.total).toBe(51);
    expect(progress.at(-1)).toEqual([51, 51]);
    expect(requested).toHaveLength(count);
    const data = Buffer.from(result.bytes);
    const rows = await readSheet(data, '差异报告');
    expect(rows).toHaveLength(53);
    expect(rows[0]).toEqual(['源行号', '状态', '业务键 · by_sku', '差异字段', '数据库旧值', '文件拟写值',
      '勾选更新', '说明', '旧值类型', '拟写值类型']);
    expect(rows[51].slice(0, 7)).toEqual(['53', '有差异', 'sku="007"', 'price', '10', '12', '否']);
    expect(rows[52].slice(0, 7)).toEqual(['53', '有差异', 'sku="007"', 'note', 'old', '=3+4', '是']);
    expect(rows[52].slice(-2)).toEqual(['文本', '文本']);
    expect(await readSheet(data, '对比范围')).toEqual(expect.arrayContaining([
      ['总记录数', '52'], ['筛选条件', '有差异'], ['导出记录数', '51'], ['全文件 · 有差异', '51'],
      ['全文件 · 无变化', '1'], ['全文件 · 重复匹配键', '0'], ['匹配方式', '业务键'],
      ['匹配字段', '["sku"]'], ['唯一索引', 'by_sku'], ['全文件勾选行数', '1'], ['导出范围勾选字段数', '1'],
    ]));
    const xml = Object.values(unzipSync(data)).map(bytes => strFromU8(bytes)).join('\n');
    expect(xml).toContain('不代表已更新');
    expect(xml).not.toMatch(/secret-pk|sensitive|omitted-row|<f[\s>]|<hyperlink|externalLink/i);
  });

  it('stops on asynchronous cancellation between batches or just before handing off the bytes', async () => {
    const { open } = await fixture(Array.from({ length: 200 }, (_, i) => 'k' + i + ',12,new'));
    const store = await open();
    for (const stage of ['batch', 'finish']) {
      const controller = new AbortController();
      const proceed = () => controller.signal.throwIfAborted();
      const exported = store.workbook('all', [], proceed, (done, total) => {
        if (stage === 'batch' && done > 0 && done < total) setImmediate(() => controller.abort());
        if (stage === 'finish' && done === total) controller.abort();
      });
      await expect(exported.then(() => 'published')).rejects.toMatchObject({ name: 'AbortError' });
    }
    expect((await store.page('token', 1, 'changed', check)).total).toBe(200);
  });

  it('checks out-of-filter selections without adding their values and omits skipped CSV data', async () => {
    const { options, open } = await fixture(['007,12,private-input', 'bad,no,private-note', ',10,private-value']);
    options.mapping[2].target = null;
    const store = await open();
    const selected = [{ position: 2, fields: ['price'] }];
    const result = await store.workbook('invalid', selected, check, check);
    const data = Buffer.from(result.bytes);
    const rows = await readSheet(data);
    expect(rows[1].slice(0, 3)).toEqual(['3', '无效值', 'sku="bad"']);
    expect(rows[1][7]).toMatch(/无法转换/);
    expect(await readSheet(data, '对比范围')).toEqual(expect.arrayContaining([
      ['全文件勾选行数', '1'], ['全文件勾选字段数', '1'], ['导出范围勾选行数', '0'], ['导出范围勾选字段数', '0'],
    ]));
    const xml = Object.values(unzipSync(data)).map(bytes => strFromU8(bytes)).join('\n');
    expect(xml).not.toMatch(/private-|sku="007"/);
    const all = await store.workbook('all', [], check, check);
    expect(Object.values(unzipSync(all.bytes)).map(bytes => strFromU8(bytes)).join('\n')).not.toContain('private-');
    expect((await readSheet(Buffer.from(all.bytes)))[3][2]).toBe('sku=缺失');
    await expect(store.workbook('invalid', [{ position: 2, fields: ['note'] }], check, check)).rejects.toThrow(CsvReviewError);
    await expect(store.workbook('unchanged', [], check, check)).rejects.toThrow(/没有可导出/);
    await expect(store.workbook(['all'] as never, [], check, check)).rejects.toThrow(CsvReviewError);
  });

  it('allows read-only export without marks and rejects an oversized value without truncation', async () => {
    const { options, open } = await fixture(['001,12,old', '002,11,' + 'x'.repeat(32768)]);
    options.registry.getSession = () => ({ config: { readOnly: true } }) as never;
    const store = await open();
    await expect(store.workbook('all', [{ position: 2, fields: ['price'] }], check, check)).rejects.toThrow(/只读/);
    await expect(store.workbook('all', [], check, check)).rejects.toThrow(/单元格长度/);
    const second = await fixture(['safe,11,old']);
    second.options.registry.getSession = options.registry.getSession;
    const readOnly = await second.open();
    const { bytes } = await readOnly.workbook('all', [], check, check);
    expect((await readSheet(Buffer.from(bytes)))[1][6]).toBe('否');
  });
});

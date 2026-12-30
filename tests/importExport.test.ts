import { attachTestDriver } from './fixtures/connector';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionConfig } from '../src/shared/types/connection';
import { ConnectionRegistry } from '../src/main/drivers/registry';
import {
  exportDatasetToFile,
  handleImportRequest,
  importDatasetFromFile,
  parseImportRecords,
  serializeExportContent,
} from '../plugins/workbenches/data/src/main/io/importExport';
import { createDemoSqliteFile } from './fixtures/demoSqlite';

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexusdb-io-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Import / Export CSV, JSON, SQL', () => {
  const io = { connectionId: 'io-conn', dbType: 'sqlite', database: 'io-demo.sqlite', tableOrCollection: 'products' } as const;

  it('keeps CSV text intact, including the last field and blank single-column records', () => {
    expect(parseImportRecords('\uFEFFid,amount,name,stamp,flag,empty,last\r\n00123,12345678901234567890.123400,中文,2026-01-02,true,,  end  \r\n', 'csv'))
      .toEqual([{ id: '00123', amount: '12345678901234567890.123400', name: '中文', stamp: '2026-01-02', flag: 'true', empty: '', last: '  end  ' }]);
    expect(parseImportRecords('code\n001\n""\n', 'csv')).toEqual([{ code: '001' }, { code: '' }]);
    expect(parseImportRecords('name\n"a\nb"\n', 'csv')).toEqual([{ name: 'a\nb' }]);
  });

  it.each([
    ['a,b\n1,2\n3\n', /第 3 行/],
    ['a,b\n"a\nb",2\n3,4,5\n', /第 4 行/],
    ['a,b\n1,2\n3,"unfinished', /第 3 行/],
    ['a,b\n1,2\n3,o"ops', /第 3 行/],
    ['a,b\n1,2\n\n', /第 3 行/],
    ['a,a\n1,2', /重复/],
    ['a, \n1,2', /空/],
  ] as const)('rejects the whole malformed CSV %j', (source, error) => {
    expect(() => parseImportRecords(source, 'csv')).toThrow(error);
  });

  it('rejects every non-object JSON item and lossy numeric identifiers', () => {
    expect(() => parseImportRecords('[{"id":1},2,null,[],false]', 'json')).toThrow(/第 2 项.*第 3 项.*第 4 项.*第 5 项/);
    expect(() => parseImportRecords('{"id":123456789012345678901}', 'json')).toThrow(/精度/);
    expect(() => parseImportRecords('{"amount":1.000000000000000000001e-2}', 'json')).toThrow(/精度/);
    expect(parseImportRecords('{"amount":0.0000001,"price":1.200}', 'json')).toEqual([{ amount: 1e-7, price: 1.2 }]);
    expect(parseImportRecords('[{"id":"00123","value":null}]', 'json')).toEqual([{ id: '00123', value: null }]);
  });

  it('exports exactly the requested rows and never expands a missing or empty scope', async () => {
    const file = path.join(makeTmpDir(), 'empty.json');
    const registry = new ConnectionRegistry();
    const fetch = vi.spyOn(registry, 'getSqlAdapter');
    const req = { ...io, format: 'json' } as const;
    for (const scope of ['page', 'selected'] as const) {
      expect(await exportDatasetToFile(file, { ...req, scope, rows: [] }, registry)).toEqual({ rowCount: 0 });
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual([]);
    }
    for (const invalid of [{}, { rows: [], exportWholeTable: true }, { scope: 'page' }, { scope: 'table', rows: [] }]) {
      await expect(exportDatasetToFile(file, { ...req, ...invalid } as never, registry)).rejects.toThrow(/范围/);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reports buffered exports including zero rows before replacing the destination', async () => {
    const dir = makeTmpDir();
    const file = path.join(dir, 'export.json');
    const registry = new ConnectionRegistry();
    const req = { ...io, format: 'json', scope: 'selected' } as const;
    const controller = new AbortController();
    const progress = vi.fn();
    const job = { signal: controller.signal, progress };
    await exportDatasetToFile(file, { ...req, rows: [] }, registry, job);
    expect(progress.mock.calls).toEqual([['export', 0, 0]]);
    progress.mockImplementationOnce(() => controller.abort());
    await expect(exportDatasetToFile(file, { ...req, rows: [{ id: 1 }] }, registry, job))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(progress).toHaveBeenLastCalledWith('export', 1, 1);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual([]);
    expect(fs.readdirSync(dir)).toEqual(['export.json']);
  });

  it('preserves the previous file and cleans up the temp file on publish failure', async () => {
    const dir = makeTmpDir();
    const file = path.join(dir, 'previous.csv');
    fs.writeFileSync(file, 'original');
    const rename = vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('busy'));
    try {
      await expect(exportDatasetToFile(file, { ...io, format: 'csv', scope: 'page', rows: [{ sku: '001' }] }, new ConnectionRegistry())).rejects.toThrow('busy');
      expect(fs.readFileSync(file, 'utf8')).toBe('original');
      expect(fs.readdirSync(dir)).toEqual(['previous.csv']);
    } finally {
      rename.mockRestore();
    }
  });
  it('serializes and parses CSV and JSON datasets cleanly', () => {
    const rows = [
      { id: 1, name: '林知行', score: 98.5 },
      { id: 2, name: 'Alex, Jr.', score: 87 },
    ];
    const csv = serializeExportContent({
      rows,
      format: 'csv',
      tableOrCollection: 'users',
      dialect: 'sqlite',
    });
    const parsedCsv = parseImportRecords(csv, 'csv');
    expect(parsedCsv).toHaveLength(2);
    expect(parsedCsv[0].name).toBe('林知行');
    expect(parsedCsv[1].name).toBe('Alex, Jr.');

    const json = serializeExportContent({
      rows,
      format: 'json',
      tableOrCollection: 'users',
      dialect: 'sqlite',
    });
    const parsedJson = parseImportRecords(json, 'json');
    expect(parsedJson).toEqual(rows);
  });

  async function sqliteFixture() {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'io-demo.sqlite');
    await createDemoSqliteFile(dbPath);

    const registry = new ConnectionRegistry();
    const binding = attachTestDriver(registry,'sqlite');
    const connCfg: ConnectionConfig = {
      id: 'io-conn',
      name: 'IO Test SQLite',
      ...binding, type: 'sqlite',
      env: 'local',
      host: 'localhost',
      port: 0,
      filePath: dbPath,
      ssh: { enabled: false, host: '', port: 22, username: '', authMethod: 'password' },
      ssl: { enabled: false, rejectUnauthorized: true },
      createdAt: '',
      updatedAt: '',
    };

    const st = await registry.connect(connCfg);
    expect(st.status).toBe('connected');
    return { dir, registry, adapter: registry.getSqlAdapter(io.connectionId) };
  }

  it('exports the chosen keys in order and rejects unsafe, stale or incomplete filters', async () => {
    const { dir, registry, adapter } = await sqliteFixture();
    try {
      const file = path.join(dir, 'products.json');
      const req = { ...io, format: 'json' } as const;
      const ids = () => parseImportRecords(fs.readFileSync(file, 'utf8'), 'json').map(row => row.id);
      const filter = { whereClause: "category = 'Software' AND id < 4", sortColumn: 'id', sortDirection: 'DESC', totalRows: 2 } as const;
      const page = await adapter.getTableData({ ...io, ...filter, table: 'products', page: 1, pageSize: 1 });
      await exportDatasetToFile(file, { ...req, scope: 'page', rows: page.rows }, registry);
      expect(ids()).toEqual([3]);
      await exportDatasetToFile(file, { ...req, scope: 'selected', rows: [] }, registry);
      expect(ids()).toEqual([]);
      await exportDatasetToFile(file, { ...req, scope: 'matching', filter }, registry);
      expect(ids()).toEqual([3, 1]);
      await exportDatasetToFile(file, { ...req, scope: 'matching', filter: { ...filter, sortColumn: 'category' } }, registry);
      expect(ids()).toEqual([1, 3]);
      for (const change of [{ totalRows: 3 }, { whereClause: ' ' }, { whereClause: '1=1; DELETE FROM products' },
        { whereClause: '1=1) UNION SELECT 1 WHERE (1' }, { sortColumn: 'unknown' }]) {
        await expect(exportDatasetToFile(file, { ...req, scope: 'matching', filter: { ...filter, ...change } }, registry)).rejects.toThrow();
        expect(ids()).toEqual([1, 3]);
      }
      await exportDatasetToFile(file, { ...req, scope: 'matching', filter: { ...filter, whereClause: 'id = -1', totalRows: 0 } }, registry);
      expect(ids()).toEqual([]);
      await exportDatasetToFile(file, { ...req, scope: 'table' }, registry);
      expect(ids().sort()).toEqual([1, 2, 3, 4, 5, 6]);
    } finally {
      await registry.disconnectAll();
    }
  });

  it('previews, verifies and maps the complete import before committing once', async () => {
    const { dir, registry, adapter } = await sqliteFixture();
    try {
      const req = { ...io, tableOrCollection: 'codes', format: 'csv' } as const;
      const file = path.join(dir, 'codes.csv');
      const choose = vi.fn(async () => file);
      const rows = () => adapter.getAllRows(io.database, 'codes');
      const preview = async () => (await handleImportRequest({ ...req, action: 'preview', mode: 'append' }, registry, choose)).preview!;
      expect((await adapter.executeQuery("CREATE TABLE codes(code TEXT PRIMARY KEY, amount TEXT, label TEXT, stamp TEXT, opt TEXT, note TEXT DEFAULT 'default', qty INTEGER)")).hasError).toBe(false);
      const source = '编号,amount,label,stamp,opt,note,qty,ignore\n00123,12345678901234567890.003200,中文,2026-12-28,,,001,discard\n';
      fs.writeFileSync(file, source);
      await expect(handleImportRequest({ ...req, filePath: file } as never, registry, choose)).rejects.toThrow(/预览/);
      expect(choose).not.toHaveBeenCalled();
      const first = await preview();
      expect(first.total).toBe(1);
      expect(first.sample[0].values).toMatchObject({ 编号: '00123', qty: '001' });
      expect(await rows()).toEqual([]);
      const mapping = first.mapping;
      mapping[0].target = 'code';
      mapping[4].conversion = 'empty-null';
      mapping[5].conversion = 'empty-default';
      mapping[6].conversion = 'integer';
      mapping[7].target = null;
      const apply = (token: string) => handleImportRequest({ ...req, action: 'apply', token, mapping }, registry, choose);
      fs.writeFileSync(file, source.replace('00123', '00987'));
      await expect(apply(first.token)).rejects.toThrow(/变化/);
      fs.writeFileSync(file, source);
      const changed = await preview();
      await adapter.executeQuery('ALTER TABLE codes ADD COLUMN extra TEXT');
      await expect(apply(changed.token)).rejects.toThrow(/变化/);
      const forged = await preview();
      expect(await handleImportRequest({ ...req, action: 'apply', token: forged.token, mapping: mapping.slice(1) }, registry, choose))
        .toMatchObject({ success: false, canRemap: true, error: expect.stringMatching(/字段/) });
      expect(await rows()).toEqual([]);
      const ready = await preview();
      expect((await apply(ready.token)).importedCount).toBe(1);
      await expect(apply(ready.token)).rejects.toThrow(/失效/);
      expect(choose).toHaveBeenCalledTimes(4);
      expect(await rows()).toEqual([{
        code: '00123', amount: '12345678901234567890.003200', label: '中文', stamp: '2026-12-28',
        opt: null, note: 'default', qty: 1, extra: null,
      }]);
      fs.writeFileSync(file, 'code,opt\n00001,\n00002,ok\n');
      expect((await importDatasetFromFile(file, req, registry)).importedCount).toBe(2);
      expect((await rows())[1]).toMatchObject({ code: '00001', opt: '', note: 'default' });
      fs.writeFileSync(file, 'code,label\n00003,ok\n00004\n');
      await expect(importDatasetFromFile(file, req, registry)).rejects.toThrow(/第 3 行/);
      fs.writeFileSync(file, '[{"code":"00003"},1,null]');
      await expect(importDatasetFromFile(file, { ...req, format: 'json' }, registry)).rejects.toThrow(/第 2 项.*第 3 项/);
      fs.writeFileSync(file, 'code,label\n00003,ok\n00123,duplicate\n');
      await expect(importDatasetFromFile(file, req, registry)).rejects.toThrow();
      expect(await rows()).toHaveLength(3);
    } finally {
      await registry.disconnectAll();
    }
  });

  it('exports SQLite table to JSON and imports CSV back into SQLite', async () => {
    const { dir, registry } = await sqliteFixture();

    const exportJsonPath = path.join(dir, 'products.json');
    const expRes = await exportDatasetToFile(
      exportJsonPath,
      {
        connectionId: 'io-conn',
        dbType: 'sqlite',
        database: 'io-demo.sqlite',
        tableOrCollection: 'products',
        format: 'json',
        scope: 'table',
      },
      registry
    );
    expect(expRes.rowCount).toBe(6);
    expect(fs.existsSync(exportJsonPath)).toBe(true);

    // Import new metrics via CSV
    const csvImportPath = path.join(dir, 'metrics_import.csv');
    fs.writeFileSync(
      csvImportPath,
      'service_name,region,p95_latency_ms,error_rate\nsearch-api,cn-hangzhou,9.5,0.0002\n',
      'utf8'
    );

    const impRes = await importDatasetFromFile(
      csvImportPath,
      {
        connectionId: 'io-conn',
        dbType: 'sqlite',
        database: 'io-demo.sqlite',
        tableOrCollection: 'system_metrics',
        format: 'csv',
      },
      registry
    );
    expect(impRes.importedCount).toBe(1);

    const adapter = registry.getSqlAdapter('io-conn');
    const rows = await adapter.getAllRows('io-demo.sqlite', 'system_metrics');
    expect(rows.some((r) => r.service_name === 'search-api')).toBe(true);

    await registry.disconnectAll();
  });
});

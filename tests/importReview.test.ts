import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { readSheet } from 'read-excel-file/universal-single-thread';
import { describe, expect, it, vi } from 'vitest';
import { ConnectionRegistry } from '../src/main/drivers/registry';
import { exportDatasetToFile, handleImportRequest } from '../src/main/io/importExport';
import { maxWorkbookBytes, parseExcelRows } from '../src/main/io/excelImport';
import { attachTestDriver } from './fixtures/connector';

function workbook(values: (string | number | null)[][], extra = '') {
  const ns = 'http://schemas.openxmlformats.org';
  const schema = ns + '/spreadsheetml/2006/main';
  const rel = ns + '/officeDocument/2006/relationships';
  const worksheet = values.map((row, i) => {
    const cells = row.map((value, j) => {
      const ref = String.fromCharCode(65 + j) + (i + 1);
      if (value === null) return '';
      if (typeof value === 'number') return `<c r="${ref}"><v>${value}</v></c>`;
      return `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`;
    });
    return `<row r="${i + 1}">${cells.join('')}</row>`;
  });
  return Buffer.from(zipSync({
    '[Content_Types].xml': strToU8(`<Types xmlns="${ns}/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>`),
    '_rels/.rels': strToU8(`<Relationships xmlns="${ns}/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
    'xl/workbook.xml': strToU8(`<workbook xmlns="${schema}" xmlns:r="${rel}"><sheets><sheet name="调价" sheetId="1" r:id="rId1"/></sheets></workbook>`),
    'xl/_rels/workbook.xml.rels': strToU8(`<Relationships xmlns="${ns}/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`),
    'xl/worksheets/sheet1.xml': strToU8(`<worksheet xmlns="${schema}"><sheetData>${worksheet.join('')}${extra}</sheetData></worksheet>`),
  }));
}

describe('Update existing rows only', () => {
  it('rejects oversized workbooks, formulas, sparse extremes and imprecise numbers', async () => {
    const columns = [['sku', 'price']];
    await expect(parseExcelRows(Buffer.alloc(maxWorkbookBytes + 1))).rejects.toThrow(/8 MiB/);
    await expect(parseExcelRows(workbook(columns, '<row r="10002"/>'))).rejects.toThrow(/10,000/);
    await expect(parseExcelRows(workbook(columns, '<row r="2"><c r="ZZ2"><v>1</v></c></row>'))).rejects.toThrow(/128/);
    await expect(parseExcelRows(workbook(columns, '<row r="2"><c r="A2"><f>1+1</f><v>2</v></c></row>'))).rejects.toThrow(/公式/);
    await expect(parseExcelRows(workbook([...columns, ['001', 1234567890123456]]))).rejects.toThrow(/精度/);
    expect(await parseExcelRows(workbook([...columns, ['001', '12345678901234567890.000']]))).toEqual([
      { position: 2, values: { sku: '001', price: '12345678901234567890.000' } },
    ]);
  });

  it('reviews all 50 XLSX entries by composite key against 200,000 SQLite products, then updates only 29 selected prices', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'connbase-review-'));
    const file = join(directory, '调价.xlsx');
    const registry = new ConnectionRegistry();
    const target = { connectionId: 'test', dbType: 'sqlite', database: 'main', tableOrCollection: 'products', format: 'xlsx' } as const;
    try {
      const binding = attachTestDriver(registry, 'sqlite');
      const status = await registry.connect({
        ...binding, id: 'test', type: 'sqlite', name: 'Test', env: 'local', host: '', port: 0, filePath: ':memory:',
        ssh: { enabled: false, host: '', port: 22, username: '', authMethod: 'password' },
        ssl: { enabled: false, rejectUnauthorized: true }, createdAt: '', updatedAt: '',
      });
      expect(status.status).toBe('connected');
      const adapter = registry.getSqlAdapter('test');
      const sql = async (text: string) => {
        const response = await adapter.executeQuery(text);
        expect(response.hasError, response.results[0]?.error).toBe(false);
        return response.results[0].rows;
      };
      await sql("CREATE TABLE products(tenant TEXT, code TEXT, price INTEGER, note TEXT, PRIMARY KEY(tenant,code))");
      await sql(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<200000)
        INSERT INTO products SELECT 'A', printf('%06d',i), 10, 'old' FROM seq`);
      const entries = Array.from({ length: 50 }, (_, i) => {
        const n = i + 1;
        const code = n === 50 ? null : String(n <= 40 ? n : n <= 45 ? n + 200000 : 46 + n % 2).padStart(6, '0');
        return ['A', code, n === 40 ? null : n <= 30 ? 20 : 10, n === 2 ? '=2+3' : n <= 30 ? 'new' : 'old'];
      });
      await writeFile(file, workbook([['tenant', 'code', 'price', 'note'], ...entries]));
      const choose = async () => file;
      const queries = vi.spyOn(adapter, 'executeQuery');
      const scan = vi.spyOn(adapter, 'getAllRows');
      const writes = vi.spyOn(adapter, 'applyMutations');
      const { preview } = await handleImportRequest({ ...target, action: 'preview', mode: 'update' }, registry, choose);
      expect(preview?.total).toBe(50);
      const { mapping, token } = preview!;
      const legacy = { ...target, action:'compare' as const, token, mapping };
      await expect(handleImportRequest(legacy as never, registry, choose)).rejects.toThrow(/匹配键/);
      const match = {kind:'primary'} as const;
      await expect(handleImportRequest({ ...target, action: 'apply', token, mapping }, registry, choose)).rejects.toThrow();
      await expect(handleImportRequest({ ...target, action: 'compare', match, token, mapping: mapping.map((m, i) => i ? m : { ...m, target: null }) }, registry, choose))
        .rejects.toThrow(/完整主键/);
      const { review } = await handleImportRequest({ ...target, action: 'compare', match, token, mapping }, registry, choose);
      expect(scan).not.toHaveBeenCalled();
      const lookups = queries.mock.calls.filter(([sql])=>sql.includes('FROM "products" WHERE'));
      expect(lookups).toHaveLength(1);
      expect(lookups[0][0]).toContain('WHERE ("tenant" = \'A\' AND "code" = \'000001\')');
      expect(review?.rows.map(r => r.status)).toEqual([
        ...Array(30).fill('changed'), ...Array(10).fill('unchanged'), ...Array(5).fill('unmatched'),
        ...Array(4).fill('duplicate'), 'missing',
      ]);
      expect(review?.rows[0]).toMatchObject({
        position: 2, matchValues: { tenant: 'A', code: '000001' },
        cells: [{ field: 'price', original: 10, proposed: '20' }, { field: 'note', original: 'old', proposed: 'new' }],
      });
      const selection = review!.rows.slice(0, 30).map(r => ({ position: r.position, fields: ['price'] }));
      const request = { ...target, action: 'update', token: review!.token, selection } as const;
      const report = { ...target, scope: 'review', token: review!.token, selection } as const;
      await expect(exportDatasetToFile(file, report, registry)).rejects.toThrow(/不能覆盖/);
      const output = join(directory, '差异报告.xlsx');
      expect(await exportDatasetToFile(output, report, registry)).toEqual({ rowCount: 50 });
      const bytes = await readFile(output);
      const xml = strFromU8(unzipSync(bytes)['xl/worksheets/sheet1.xml']);
      expect(xml).not.toMatch(/<f[\s>]/);
      expect(xml).toContain('t="inlineStr"');
      const details = await readSheet(bytes);
      expect(new Set(details.slice(1).map(row => row[0])).size).toBe(50);
      expect(details[1].slice(3, 7)).toEqual(['price', '10', '20', '是']);
      expect(details.find(row => row[5] === '=2+3')?.[6]).toBe('否');
      for (const bad of [
        [{ position: 42, fields: ['price'] }], [{ position: 2, fields: ['tenant'] }],
        [{ position: 2, fields: ['price', 'price'] }], [selection[0], selection[0]],
      ]) await expect(handleImportRequest({ ...request, selection: bad }, registry, choose)).rejects.toThrow();
      await sql("UPDATE products SET price=11 WHERE tenant='A' AND code='000001'");
      const second = await handleImportRequest(request, registry, choose);
      expect(second.review?.rows[0].status).toBe('conflict');
      expect(second.review?.rows.filter(r => r.status === 'changed')).toHaveLength(29);
      expect(writes).not.toHaveBeenCalled();
      await expect(handleImportRequest(request, registry, choose)).rejects.toThrow(/失效/);
      await expect(exportDatasetToFile(output, report, registry)).rejects.toThrow(/失效/);
      const confirm = { ...request, token: second.review!.token, selection: selection.slice(1) };
      if (!adapter.capabilities?.['sql.safe-mutations']) {
        expect(second.review!.writeRestriction).toMatch(/仅可核对/);
        await expect(handleImportRequest(confirm, registry, choose)).rejects.toThrow(/仅可核对/);
        expect(writes).not.toHaveBeenCalled();
        return;
      }
      expect((await handleImportRequest(confirm, registry, choose)).importedCount).toBe(29);
      expect(writes).toHaveBeenCalledTimes(1);
      expect(writes.mock.calls[0][0].mutations[0]).toEqual({
        type: 'update', primaryKeys: { tenant: 'A', code: '000002' }, originalValues: { price: 10 }, changes: { price: '20' },
      });
      expect(await sql("SELECT count(*) AS n, sum(price=20) AS changed, sum(price=11) AS conflict, sum(note='new') AS touched FROM products"))
        .toEqual([{ n: 200000, changed: 29, conflict: 1, touched: 0 }]);
    } finally {
      await registry.disconnectAll();
      await rm(directory, { force: true, recursive: true });
    }
  }, 45000);
});

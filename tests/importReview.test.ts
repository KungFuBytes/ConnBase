import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { readSheet } from 'read-excel-file/universal-single-thread';
import { describe, expect, it, vi } from 'vitest';
import { ConnectionRegistry } from '../src/main/drivers/registry';
import { exportDatasetToFile, handleImportRequest } from '../plugins/workbenches/data/src/main/io/importExport';
import { maxWorkbookBytes, readExcelWorkbook } from '../plugins/workbenches/data/src/main/io/excelImport';
import { textWorkbook } from '../plugins/workbenches/data/src/main/io/textWorkbook';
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
    await expect(readExcelWorkbook(Buffer.alloc(maxWorkbookBytes + 1))).rejects.toThrow(/8 MiB/);
    await expect(readExcelWorkbook(workbook(columns, '<row r="10002"/>'))).rejects.toThrow(/10,000/);
    await expect(readExcelWorkbook(workbook(columns, '<row r="2"><c r="ZZ2"><v>1</v></c></row>'))).rejects.toThrow(/128/);
    await expect(readExcelWorkbook(workbook(columns, '<row r="2"><c r="A2"><f>1+1</f><v>2</v></c></row>'))).rejects.toThrow(/公式/);
    await expect(readExcelWorkbook(workbook([...columns, ['001', 1234567890123456]]))).rejects.toThrow(/精度/);
    expect((await readExcelWorkbook(workbook([...columns, ['001', '12345678901234567890.000']]))).rows).toEqual([
      { position: 2, source: { sheet:'调价', row:2 }, values: { sku: '001', price: '12345678901234567890.000' } },
    ]);
  });

  it.runIf(process.env.CONNBASE_TEST_DEV_CBP_DIR)('selects sheets once, checks duplicates across sheets and updates only one of two second rows', async () => {
    const root=await mkdtemp(join(tmpdir(),'cb-import-tabs-'));
    const file=join(root,'offers.xlsx'),report=join(root,'report.xlsx');
    const registry=new ConnectionRegistry();
    const connectionId='offers';
    const pick=vi.fn(async()=>file);
    const book=textWorkbook();
    for(const title of ['差异报告','对比范围'] as const) {
      const line=book.worksheet(title,[12,12,12,12]);
      if(title==='差异报告'){
        line(['tenant','sku','price','note']);
        line(['A','001','42','changed']);
        line(['C','002','17','duplicate']);
      } else {
        line(['单价','note','tenant','sku']);
        line(['42','changed','B','001']);
        line(['17','duplicate','C','002']);
      }
    }
    const original=Buffer.from(book.finish());
    try {
      await writeFile(file,original);
      const binding=attachTestDriver(registry,'sqlite');
      await registry.connect({...binding,id:connectionId,type:'sqlite',name:'Test',env:'local',host:'',port:0,
        filePath:join(root,'offers.sqlite'),createdAt:'',updatedAt:'',
        ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},ssl:{enabled:false,rejectUnauthorized:true}});
      const adapter=registry.getSqlAdapter(connectionId);
      const database=(await adapter.getSchemaTree()).databases[0].name;
      const sql=async(text:string)=>{
        const result=await adapter.executeQuery(text,database);
        expect(result.hasError,result.results[0].error).toBe(false);
        return result.results[0].rows;
      };
      await sql('CREATE TABLE items(id INTEGER PRIMARY KEY,tenant TEXT NOT NULL,sku TEXT NOT NULL,price INTEGER,note TEXT)');
      await sql('CREATE UNIQUE INDEX by_sku ON items(tenant,sku)');
      await sql("INSERT INTO items VALUES(1,'A','001',10,'keep'),(2,'B','001',12,'keep'),(3,'C','002',20,'keep')");
      const target={connectionId,dbType:'sqlite',database,tableOrCollection:'items',format:'xlsx'} as const;
      const open=()=>handleImportRequest({...target,action:'preview',mode:'update'},registry,pick);
      const links=[{sheet:'对比范围',header:'price',source:'单价'}];
      const select=(token:string,sheets:string[],columnLinks=sheets.length===2?links:[])=>
        handleImportRequest({...target,action:'sheets',token,sheets,columnLinks},registry,pick);
      const match={kind:'unique',index:'by_sku'} as const;
      const catalog=await open();
      expect(catalog.preview).toBeUndefined();
      expect(catalog.workbook?.sheets.map(s=>[s.name,s.rows])).toEqual([['差异报告',2],['对比范围',2]]);
      const first=catalog.workbook!.token;
      await expect(handleImportRequest({...target,action:'compare',token:first,match,mapping:[]},registry,pick)).rejects.toThrow(/工作表/);
      for(const names of [[],['不存在'],['对比范围','对比范围']]) await expect(select(first,names)).rejects.toThrow();
      const one=(await select(first,['对比范围'])).preview!;
      expect(one.total).toBe(2);
      await expect(select(first,['差异报告'])).rejects.toThrow(/失效/);
      const names=['对比范围','差异报告'];
      await expect(handleImportRequest({...target,action:'sheets',token:one.token,sheets:names} as never,registry,pick))
        .rejects.toThrow(/工作表/);
      await expect(select(one.token,names,[])).rejects.toThrow(/表头|对应/);
      const both=(await select(one.token,names)).preview!;
      expect(both.selectedSheets).toEqual(['差异报告','对比范围']);
      expect(both.columnLinks).toEqual(links);
      expect(both.sample[2].values).toEqual({tenant:'B',sku:'001',price:'42',note:'changed'});
      both.columnLinks![0].source='note'; // The renderer cannot change the host's saved selection.
      expect(both.total).toBe(4);
      const compare=(token:string)=>handleImportRequest({...target,action:'compare',token,match,mapping:both.mapping},registry,pick);
      await expect(compare(one.token)).rejects.toThrow(/失效/);
      const review=(await compare(both.token)).review!;
      expect(review.rows.map(r=>[r.position,r.source?.sheet,r.source?.row,r.status])).toEqual([
        [2,'差异报告',2,'changed'],[3,'差异报告',3,'duplicate'],[4,'对比范围',2,'changed'],[5,'对比范围',3,'duplicate']]);
      await expect(select(review.token,names)).rejects.toThrow();
      expect(pick).toHaveBeenCalledTimes(1);
      const selection=[{position:4,fields:['price']}];
      await exportDatasetToFile(report,{...target,scope:'review',token:review.token,selection},registry);
      const [header,...details]=await readSheet(await readFile(report));
      expect(header[8]).toBe('源工作表');
      expect(details.filter(r=>r[6]==='是').map(r=>[r[8],r[0],r[3]])).toEqual([['对比范围','2','price']]);
      const apply={...target,action:'update',token:review.token,selection} as const;
      const forged={...apply,sheets:['差异报告']};
      await expect(handleImportRequest(forged,registry,pick)).rejects.toThrow(/参数无效/);
      await expect(handleImportRequest({...apply,selection:[{position:3,fields:['price']}]},registry,pick)).rejects.toThrow();
      const recheck=await handleImportRequest({...apply,action:'recheck'},registry,pick);
      expect(recheck.review!.rows[2].source).toEqual({sheet:'对比范围',row:2});
      const fresh={...apply,token:recheck.review!.token};
      await expect(handleImportRequest(apply,registry,pick)).rejects.toThrow(/失效/);
      const gate={check:()=>{},approve:async()=>writeFile(file,workbook([['sku','price'],['001',90]]))};
      await expect(handleImportRequest(fresh,registry,pick,gate)).rejects.toThrow();
      expect(await sql("SELECT price FROM items WHERE tenant='B'")).toEqual([{price:12}]);
      await writeFile(file,original);
      expect((await handleImportRequest(fresh,registry,pick,{check:()=>{},approve:async()=>{}})).importedCount).toBe(1);
      await expect(handleImportRequest(fresh,registry,pick)).rejects.toThrow(/失效/);
      await expect(handleImportRequest(apply,registry,pick)).rejects.toThrow(/失效/);
      expect((await sql('SELECT price,note FROM items ORDER BY id')).map(r=>[r.price,r.note]))
        .toEqual([[10,'keep'],[42,'keep'],[20,'keep']]);
      expect(await readFile(file)).toEqual(original);
      const again=(await select((await open()).workbook!.token,names)).preview!;
      const rerun=(await compare(again.token)).review!;
      expect(rerun.rows[2].cells.map(c=>c.field)).toEqual(['note']);
      const next=(await open()).workbook!;
      await writeFile(file,Buffer.concat([original,Buffer.from('changed')]));
      await expect(select(next.token,names)).rejects.toThrow();
      await writeFile(file,original);
      await sql('ALTER TABLE items ADD COLUMN extra TEXT');
      await expect(select(next.token,names)).rejects.toThrow(/变化/);
      await writeFile(file,workbook([['sku','2026','2025','tenant'],['001','20','18','B']]));
      const numericHeaders=(await open()).preview!;
      expect(numericHeaders.mapping.map(m=>m.source)).toEqual(['sku','2026','2025','tenant']);
      expect(numericHeaders.selectedSheets).toEqual(['调价']);
      await sql('ALTER TABLE items ADD COLUMN amount REAL');
      await sql("UPDATE items SET amount=12.5, note='12.5' WHERE id=1");
      await sql('UPDATE items SET amount=12 WHERE id=2');
      await sql('UPDATE items SET amount=12.5 WHERE id=3');
      await writeFile(file,workbook([['tenant','sku','amount','note'],
        ['A','001','12.50','12.50'],['B','001','12.00','keep'],['C','002','12.50000000000000001','keep']]));
      const amounts=(await open()).preview!;
      const precise=await handleImportRequest({...target,action:'compare',token:amounts.token,match,
        mapping:amounts.mapping},registry,pick);
      expect(precise.review!.rows.map(r=>r.cells.map(c=>c.field))).toEqual([['note'],[],['amount']]);
    } finally {
      await registry.disconnectAll();
      await rm(root,{recursive:true,force:true});
    }
  },30000);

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
      expect(details[0][8]).toBe('源工作表');
      expect(details.slice(1).every(row=>row[8]==='调价')).toBe(true);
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

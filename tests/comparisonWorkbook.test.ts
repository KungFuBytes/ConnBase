import { strFromU8, unzipSync } from 'fflate';
import { readSheet } from 'read-excel-file/universal-single-thread';
import { expect, it } from 'vitest';
import { reviewWorkbook } from '../plugins/workbenches/data/src/main/io/reviewWorkbook';
import { comparisonWorkbook } from '../plugins/workbenches/data/src/main/io/comparisonWorkbook';
import type { ComparedRow, ComparisonSummary } from '../src/shared/types/rowComparison';
import { ComparisonError } from '../src/shared/utils/comparisonRows';

const left = { connectionId: 'private-left', database: 'shop', schema: 'sales', table: 'source' };
const right = { connectionId: 'private-right', database: 'stock', table: 'destination' };
const summary: ComparisonSummary = {
  kind: 'report', token: 'private-token', sync: { production: true }, mapping:{kind:'names'},
  match: { kind: 'unique', fields: ['tenant', 'sku'], leftIndex: 'old_sku', rightIndex: 'new_sku', stamp: 'private-stamp' },
  counts: { left: 1, right: 1, changed: 1, same: 10 }, keys: ['tenant', 'sku'],
  fields: ['note', 'price'], ignored: [], excluded: [], leftRows: 12, rightRows: 12,
};
const filter = { filter: 'differences' as const, query: '' };
const key = { tenant: 1, sku: '000123' };
const xml = (book: Uint8Array) => Object.values(unzipSync(book)).map(part => strFromU8(part)).join('\n');

it('preserves the import review layout and literal formula-like text', async () => {
  const book = reviewWorkbook({ token: 'token', match: { kind: 'primary' }, rows: [
    { position: 4, status: 'changed', matchValues: { sku: '0012' },
      cells: [{ field: 'price', original: null, proposed: '=2+3' }, { field: 'note', original: '', proposed: '001' }] },
  ] }, [{ position: 4, fields: ['price'] }]);
  const rows = await readSheet(Buffer.from(book));
  expect(rows[0]).toEqual(['源行号', '状态', '主键', '差异字段', '数据库旧值', '文件拟写值', '勾选更新', '说明']);
  expect(rows[1].slice(0, 7)).toEqual(['4', '有差异', 'sku="0012"', 'price', 'NULL', '=2+3', '是']);
  expect(rows[2].slice(3, 7)).toEqual(['note', '""', '001', '否']);
  expect(xml(book)).toContain('autoFilter ref="A1:H3"');
});

it('writes changed fields only, including a typed key, both tables and the actual report scope', async () => {
  const report = comparisonWorkbook(summary, left, right, { filter: 'changed', query: 'private-search' }, 1);
  report.add({ status: 'changed', key, different: ['note'],
    left: { ...key, note: '=2+3', price: 'unchanged-private', local_id: 'private-pk-left' },
    right: { ...key, note: '00001', price: 'unchanged-private', other_id: 'private-pk-right' } });
  const book = report.finish();
  const rows = await readSheet(Buffer.from(book));
  expect(rows).toHaveLength(2);
  expect(rows[0]).toEqual(['状态', '匹配键', '字段名', '左值', '左类型', '右值', '右类型', '左库表', '右库表']);
  expect(rows[1]).toEqual(['值不同', JSON.stringify(key), 'note', '=2+3', '文本', '00001', '文本',
    'shop.sales.source', 'stock.destination']);
  const scope = await readSheet(Buffer.from(book), '对比范围');
  expect(scope).toEqual(expect.arrayContaining([
    ['筛选', '值不同'], ['已搜索', '是'], ['匹配方式', '业务键'], ['左方唯一索引', 'old_sku'],
    ['右方唯一索引', 'new_sku'], ['左表行数', '12'], ['右表行数', '12'], ['命中记录数', '1'],
  ]));
  const contents = xml(book);
  expect(contents).toContain('非同一快照');
  expect(contents).not.toMatch(/private|local_id|other_id|<f[\s>]|<hyperlink|externalLink/i);
  expect(contents).toContain('autoFilter ref="A1:I2"');
});

const makeLeft = (note: unknown): ComparedRow => ({
  status: 'left', key, different: [], left: { ...key, note, price: '4.00' },
});
const single = () => comparisonWorkbook(summary, left, right, { filter: 'left', query: '' }, 1);

it('lists both physical column names and the key mapping without the host stamp', async()=>{
  const pairs=['price','sku','note','tenant'].map((left,i)=>({left,right:['amount','code','memo','store'][i]}));
  const report=comparisonWorkbook({...summary,mapping:{kind:'pairs',key:'unique',stamp:'private-proof',pairs}},
    left,right,{filter:'left',query:''},1);
  report.add(makeLeft('new'));
  const data=Buffer.from(report.finish());
  const rows=await readSheet(data);
  expect(rows.map(r=>r[9])).toEqual(['右方字段名','memo','amount']);
  const scope=await readSheet(data,'对比范围');
  expect(scope).toEqual(expect.arrayContaining([['字段映射',JSON.stringify(pairs)],['右方匹配字段','["store","code"]']]));
  expect(xml(data)).not.toContain('private-proof');
});

it('exports both original identifiers for converted matches and rejects a mismatched key',async()=>{
  const create=()=>comparisonWorkbook({...summary,keys:['id'],match:{kind:'primary'},
    fields:['note'],mapping:{kind:'pairs',key:'primary',stamp:'proof',pairs:[
      {left:'id',right:'code',conversion:{engine:'sqlite',from:'INTEGER',to:'TEXT',kind:'integerToText'}},
      {left:'note',right:'memo'},
    ]},counts:{left:0,right:0,changed:1,same:0},leftRows:1,rightRows:1},left,right,filter,1);
  const record=(id:string):ComparedRow=>({key:{id:42},status:'changed',different:['note'],
    left:{id:42,note:'new'},right:{id,note:'old'}});
  const report=create();
  report.add(record('42'));
  const rows=await readSheet(Buffer.from(report.finish()));
  expect(rows[0].at(-1)).toBe('右方匹配键原值');
  expect(rows[1][1]).toBe('{"id":42}');
  expect(rows[1].at(-1)).toBe('{"code":"42"}');
  expect(()=>create().add(record('0042'))).toThrow(ComparisonError);
  expect(()=>create().add(record('43'))).toThrow(ComparisonError);
});

const pricePairs = [
  { left: 'id', right: 'id' },
  { left: 'note', right: 'memo' },
  { left: 'price', right: 'amount',
    conversion: { engine: 'sqlite', from: 'INTEGER', to: 'TEXT', kind: 'integerToText' } as const },
];
const priceReport = () => comparisonWorkbook({
  ...summary, keys: ['id'], match: { kind: 'primary' },
  mapping: { kind: 'pairs', key: 'primary', stamp: 'private-proof', pairs: pricePairs },
  counts: { left: 0, right: 0, changed: 2, same: 0 }, leftRows: 2, rightRows: 2,
}, left, right, filter, 2);
const priceRow = (id: number, amount: string, different: string[]): ComparedRow => ({
  status: 'changed', key: { id }, different,
  left: { id, note: 'new', price: 18 }, right: { id, note: 'old', price: amount },
});

it('compares converted prices but exports only changed fields with their original values and types', async () => {
  const report = priceReport();
  report.add(priceRow(1, '18', ['note']));
  report.add(priceRow(2, '0018', ['note', 'price']));
  const data = Buffer.from(report.finish());
  const rows = await readSheet(data, '差异报告');
  expect(rows.slice(1).map(row => [...row.slice(1, 7), row[9]])).toEqual([
    ['{"id":1}', 'note', 'new', '文本', 'old', '文本', 'memo'],
    ['{"id":2}', 'note', 'new', '文本', 'old', '文本', 'memo'],
    ['{"id":2}', 'price', '18', '数字', '0018', '文本', 'amount'],
  ]);
  expect(await readSheet(data, '对比范围')).toEqual(expect.arrayContaining([
    ['字段映射', JSON.stringify(pricePairs)],
    ['类型转换', expect.stringContaining('明细保留两侧原值')],
    ['转换列', 'price (INTEGER) → amount (TEXT)'],
    ['命中记录数', '2'],
  ]));
  expect(xml(data)).not.toContain('private-proof');
});

it('rejects extra or missing price differences after conversion and discards partial output', () => {
  for (const invalid of [priceRow(2, '18', ['note', 'price']), priceRow(2, '0018', ['note'])]) {
    const report = priceReport();
    report.add(priceRow(1, '18', ['note']));
    expect(() => report.add(invalid)).toThrow(ComparisonError);
    expect(report.finish).toThrow(ComparisonError);
  }
});

it('records unmapped column names on each side without reading omitted values', async()=>{
  const pairs=['price','sku','note','tenant'].map((left,i)=>({left,right:['amount','code','memo','store'][i]}));
  const mapping={kind:'partial' as const,key:'unique' as const,stamp:'private-proof',pairs,
    omitted:{left:['memo'],right:['note','approver']}};
  const report=comparisonWorkbook({...summary,mapping},left,right,{filter:'left',query:''},1);
  const row=makeLeft('new');
  row.left!.memo='private-cost';
  report.add(row);
  const data=Buffer.from(report.finish());
  const scope=await readSheet(data,'对比范围');
  expect(scope).toEqual(expect.arrayContaining([['左方未映射列','["memo"]'],['右方未映射列','["note","approver"]']]));
  expect(scope.map(r=>r[0])).not.toContain('未参与对比的列数');
  expect(xml(data)).not.toContain('private-');
  for (const omitted of [{left:[],right:[]},{left:['price'],right:[]},{left:[],right:['amount']},
    {left:['memo','memo'],right:['approver']}]) {
    expect(()=>comparisonWorkbook({...summary,mapping:{...mapping,omitted}},left,right,{filter:'left',query:''},1))
      .toThrow(ComparisonError);
  }
});

it('guards the complete report against malformed, hidden, partial or duplicate differences', () => {
  const changed: ComparedRow = { status: 'changed', key, different: ['note'],
    left: { ...key, note: 'first', price: 1 }, right: { ...key, note: 'second', price: 1 } };
  for (const bad of [
    { ...changed, status: 'same' }, { ...changed, status: 'uncertain' },
    { ...changed, key: { tenant: 1 } }, { ...changed, key: { ...key, sku: 'other' } },
    { ...changed, left: undefined }, { ...changed, right: { ...key, note: 'second' } },
    { ...changed, different: ['note', 'hidden_pk'] }, { ...changed, different: [] },
    { ...changed, different: ['note', 'note'] }, { ...changed, different: ['price'] },
    { ...changed, status: 'left' }, { ...changed, status: 'right' },
  ]) {
    const report = comparisonWorkbook(summary, left, right, { filter: 'changed', query: '' }, 1);
    expect(() => report.add(bad as ComparedRow)).toThrow(ComparisonError);
    expect(report.finish).toThrow(ComparisonError);
  }
  expect(() => single().add(changed)).toThrow(ComparisonError);
  expect(single().finish).toThrow(ComparisonError);
  const report = comparisonWorkbook(summary, left, right, filter, 3);
  report.add(makeLeft('x'));
  expect(() => report.add(changed)).toThrow(ComparisonError);
  expect(() => comparisonWorkbook(summary, left, right, filter, 4)).toThrow(ComparisonError);
  expect(() => comparisonWorkbook(summary, left, right, filter, 2)).toThrow(ComparisonError);
});

it('rejects unsafe, invalid and oversized cells without partial output or value disclosure', () => {
  for (const bad of [undefined, Infinity, NaN, 2 ** 53, 12n, 'secret\u0000', 'secret\ufffd', 'secret\ud800',
    new Date('invalid'), [new Date()], 'secret'.repeat(6000), new Uint8Array(16384)]) {
    const report = single();
    expect(() => report.add(makeLeft(bad))).toThrow(ComparisonError);
    expect(report.finish).toThrow(ComparisonError);
  }
  expect(() => single().add(makeLeft('x'.repeat(32768)))).toThrow(/长度/);
  const brokenKey = { ...key, sku: 'broken\ud800' };
  expect(() => single().add({ status: 'left', different: [], key: brokenKey,
    left: { ...brokenKey, note: 'sku', price: 1 } })).toThrow(ComparisonError);
  expect(() => single().add(makeLeft({ nested: ['\ud800'] }))).toThrow(ComparisonError);
  expect(() => single().add(makeLeft([, 'x']))).toThrow(ComparisonError);
  expect(() => single().add(makeLeft({ nested: [-0] }))).toThrow(ComparisonError);
  expect(() => comparisonWorkbook(summary, { ...left, database: 'x'.repeat(32768) }, right, filter, 3))
    .toThrow(ComparisonError);
});

it('protects OOXML escapes and writes the exact maximum length as text, with no formula or link parts', async () => {
  const report = single();
  const text = '=SUM(A1)&<>"_x0041_\r\n\u0001';
  report.add({ ...makeLeft(text), left: { ...key, note: text, price: '0'.repeat(32767) } });
  const book = report.finish();
  const contents = xml(book);
  expect(contents).toContain('=SUM(A1)&amp;&lt;&gt;"_x005F_x0041__x000d_\n_x0001_');
  expect(contents).not.toMatch(/<f[\s>]|<hyperlink|externalLink/i);
  expect((await readSheet(Buffer.from(book)))[2][3]).toBe('0'.repeat(32767));
  expect(report.finish).toThrow(ComparisonError);
});

it('rejects more than 32 MiB of expanded worksheet XML during add, even for highly compressible values', () => {
  const report = comparisonWorkbook({ ...summary, counts: { left: 300, right: 0, changed: 0, same: 0 },
    leftRows: 300, rightRows: 0 }, left, right, filter, 300);
  const note = '<'.repeat(32767);
  expect(() => {
    for (let i = 0; i < 300; i++) {
      const row = { ...key, tenant: i };
      report.add({ status: 'left', different: [], key: row, left: { ...row, note, price: 1 } });
    }
  }).toThrow(/32 MiB/);
  expect(report.finish).toThrow(ComparisonError);
});

it('distinguishes blank text, literal markers, NULL and missing records on both sides', async () => {
  const report = comparisonWorkbook(summary, left, right, filter, 3);
  report.add({ status: 'left', key, different: [], left: { ...key, note: null, price: '' } });
  const key2 = { ...key, tenant: 2 };
  report.add({ status: 'right', key: key2, different: [], right: { ...key2, note: 'NULL', price: '""' } });
  const key3 = { ...key, tenant: 3 };
  report.add({ status: 'changed', key: key3, different: ['note', 'price'],
    left: { ...key3, note: false, price: 120 }, right: { ...key3, note: 'false', price: '120' } });
  const rows = await readSheet(Buffer.from(report.finish()));
  expect(rows.slice(1).map(r => r.slice(2, 7))).toEqual([
    ['note', 'NULL', '数据库 NULL', '—', '无此行'], ['price', '""', '空字符串', '—', '无此行'],
    ['note', '—', '无此行', 'NULL', '文本'], ['price', '—', '无此行', '""', '文本'],
    ['note', 'false', '布尔', 'false', '文本'], ['price', '120', '数字', '120', '文本'],
  ]);
});

it('retains a single row when a table only has primary keys', async () => {
  const report = comparisonWorkbook({ ...summary, match: { kind: 'primary' }, fields: [] },
    left, right, { filter: 'left', query: '' }, 1);
  report.add({ status: 'left', key: { sku: key.sku, tenant: 1 }, left: key, different: [] });
  const book = report.finish();
  const rows = await readSheet(Buffer.from(book));
  expect(rows).toHaveLength(2);
  expect(rows[1].slice(0, 3)).toEqual(['仅左方', JSON.stringify(key), '（仅匹配键）']);
  expect(await readSheet(Buffer.from(book), '对比范围')).toContainEqual(['匹配方式', '主键']);
});

it('keeps binary data, UTC dates, objects and arrays distinct without implicit string conversion', async () => {
  const report = comparisonWorkbook(summary, left, right, { filter: 'changed', query: '' }, 1);
  const date = new Date('2025-05-18T12:14:15.000Z');
  report.add({ status: 'changed', key, different: ['note', 'price'],
    left: { ...key, note: Uint8Array.of(0, 10, 255), price: date },
    right: { ...key, note: { a: '0012' }, price: [true, null] } });
  const rows = await readSheet(Buffer.from(report.finish()));
  expect(rows[1].slice(3, 7)).toEqual(['000AFF', '二进制（十六进制）', '{"a":"0012"}', '对象（JSON）']);
  expect(rows[2].slice(3, 7)).toEqual([date.toISOString(), '日期时间（UTC）', '[true,null]', '数组（JSON）']);
});

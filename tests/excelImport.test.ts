import { strToU8, unzipSync, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { maxWorkbookBytes, readExcelWorkbook } from '../plugins/workbenches/data/src/main/io/excelImport';

type Tab = { name: string; data: string; state?: string; extra?: string; relationship?: number };
function workbook(...tabs: Tab[]) {
  const root = 'http://schemas.openxmlformats.org';
  const schema = root + '/spreadsheetml/2006/main';
  const rel = root + '/officeDocument/2006/relationships';
  const pkg = root + '/package/2006/relationships';
  const sheets = tabs.map(({ name, state, relationship }, i) =>
    '<sheet name="' + name + '" sheetId="' + (100 - i) + '" r:id="r' + (relationship ?? i) +
      '"' + (state ? " state='" + state + "'" : '') + '/>');
  const refs = tabs.map((_, i) => '<Relationship Type="' + rel + '/worksheet" Id="r' + i +
    '" Target="' + (i % 2 ? '/xl/' : '') + 'worksheets/tab' + i + '.xml"/>');
  // Neither archive order nor numeric IDs describe the visible tab order.
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8('<Types xmlns="' + root + '/package/2006/content-types"/>'),
    '_rels/.rels': strToU8('<Relationships xmlns="' + pkg + '"><Relationship Id="r0" Type="' + rel +
      '/officeDocument" Target="xl/workbook.xml"/></Relationships>'),
    'xl/workbook.xml': strToU8('<workbook xmlns="' + schema + '" xmlns:r="' + rel + '"><sheets>' +
      sheets.join('') + '</sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': strToU8('<Relationships xmlns="' + pkg + '">' +
      refs.reverse().join('') + '</Relationships>'),
  };
  for (let i = tabs.length - 1; i >= 0; i--) {
    files['xl/worksheets/tab' + i + '.xml'] = strToU8('<worksheet xmlns="' + schema + '">' +
      (tabs[i].extra ?? '') + '<sheetData>' + tabs[i].data + '</sheetData></worksheet>');
  }
  return Buffer.from(zipSync(files));
}

const text = (ref: string, value: string) => '<c r="' + ref + '" t="inlineStr"><is><t>' + value + '</t></is></c>';
const row = (index: number, cells: string) => '<row r="' + index + '">' + cells + '</row>';
const header = row(1, text('A1', 'sku') + text('B1', 'price'));
const first = { name: '东区', data: header + row(3, text('A3', '001') + '<c r="B3"><v>12.50</v></c>') + '<row r="4"/>' };
const last = { name: '西区', data: header + row(2, text('A2', '002') + text('B2', '12345678901234567890.00')) };

function styledNumber(format: string) {
  const data = header + row(5, '<c r="A5" s="1"><v>7</v></c>');
  const files = unzipSync(workbook(first, { ...last, data }));
  files['xl/styles.xml'] = strToU8('<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<numFmts count="1"><numFmt numFmtId="164" formatCode="' + format.replaceAll('"', '&quot;') + '"/></numFmts>' +
    '<cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="164" applyNumberFormat="1"/></cellXfs></styleSheet>');
  return Buffer.from(zipSync(files));
}

describe('Excel 工作表选择', () => {
  it('单表自动选中，保留文本编号和高精度文本', async () => {
    expect(await readExcelWorkbook(workbook(last))).toEqual({
      sheets: [{ name: '西区', rows: 1, headers: ['sku', 'price'] }], selectedSheets: ['西区'],
      rows: [{ position: 2, source: { sheet: '西区', row: 2 }, values: { sku: '002', price: '12345678901234567890.00' } }],
    });
  });

  it('多表先返回目录，允许跳过说明页和空表，按工作簿顺序合并且保留空行', async () => {
    const notes = { name: '说明', data: row(1, text('A1', '注意')) + row(2, text('B2', '说明正文')) };
    const bytes = workbook(notes, first, { name: '空表', data: '' }, last);
    const catalog = await readExcelWorkbook(bytes);
    expect(catalog).toEqual({
      sheets: [
        { name: '说明', rows: 1, headers: [] },
        { name: '东区', rows: 3, headers: ['sku', 'price'] },
        { name: '空表', rows: 0, headers: [] },
        { name: '西区', rows: 1, headers: ['sku', 'price'] },
      ], selectedSheets: [], rows: [],
    });
    const selected = await readExcelWorkbook(bytes, ['西区', '东区']);
    expect(selected.sheets).toEqual(catalog.sheets);
    expect(selected.selectedSheets).toEqual(['东区', '西区']);
    expect(selected.rows).toEqual([
      { position: 2, source: { sheet: '东区', row: 2 }, values: { sku: '', price: '' } },
      { position: 3, source: { sheet: '东区', row: 3 }, values: { sku: '001', price: '12.50' } },
      { position: 4, source: { sheet: '东区', row: 4 }, values: { sku: '', price: '' } },
      { position: 5, source: { sheet: '西区', row: 2 }, values: { sku: '002', price: '12345678901234567890.00' } },
    ]);
    expect((await readExcelWorkbook(bytes, ['西区'])).rows).toEqual((await readExcelWorkbook(workbook(last))).rows);
    for (const name of ['说明', '空表']) await expect(readExcelWorkbook(bytes, [name])).rejects.toThrow(/表头|数据行/);
  });

  it('拒绝空选择、重复项、伪造名称、非数组和稀疏选择', async () => {
    const bytes = workbook(first, last);
    for (const selection of [[], ['东区', '东区'], ['东区', '不存在'], [' 东区'], [null], '西区', null, Array(1)]) {
      await expect(readExcelWorkbook(bytes, selection as string[])).rejects.toThrow(/工作表/);
    }
    await expect(readExcelWorkbook(workbook(first), [])).rejects.toThrow(/工作表/);
  });

  it('拒绝同名工作表、重用工作表引用和隐藏表，即使仅选择可见表', async () => {
    for (const name of ['东  区', '东　区', ' 东 区', '东 \u200b区']) {
      await expect(readExcelWorkbook(workbook({ ...first, name: '东 区' }, { ...last, name }))).rejects.toThrow(/重复/);
    }
    for (const name of ['Stock', 'stock', 'St&#111;ck']) {
      await expect(readExcelWorkbook(workbook({ ...first, name: 'Stock' }, { ...last, name }))).rejects.toThrow(/重复/);
    }
    await expect(readExcelWorkbook(workbook(first, { ...last, relationship: 0 }))).rejects.toThrow(/引用/);
    for (const state of ['hidden', 'veryHidden', 'hidd&#101;n']) {
      await expect(readExcelWorkbook(workbook(first, { ...last, state }), ['东区'])).rejects.toThrow(/隐藏/);
    }
  });

  it('按第一张所选表的原列名和顺序读异序表，保留空格、编号、稀疏行和原位置', async () => {
    const data=row(1,text('A1','price')+text('B1','sku'))+row(2,text('A2',' 9.90 ')+text('B2','0007'))+
      row(4,text('B4','0008'));
    const bytes=workbook(first,{...last,data});
    const result=await readExcelWorkbook(bytes,['西区','东区']);
    expect(result.rows.slice(3)).toEqual([
      {position:5,source:{sheet:'西区',row:2},values:{sku:'0007',price:' 9.90 '}},
      {position:6,source:{sheet:'西区',row:3},values:{sku:'',price:''}},
      {position:7,source:{sheet:'西区',row:4},values:{sku:'0008',price:''}},
    ]);
    expect(result.sheets[1].headers).toEqual(['price','sku']);
  });

  it('只允许为名称不同的列指定完整的一对一映射，拒绝偷换同名列和多余绑定',async()=>{
    const data=row(1,text('A1','单价')+text('B1','SKU'))+row(2,text('A2','19.90')+text('B2','001'));
    const bytes=workbook(first,{...last,data});
    const links=[{sheet:'西区',header:'sku',source:'SKU'},{sheet:'西区',header:'price',source:'单价'}];
    const names=['东区','西区'];
    const result=await readExcelWorkbook(bytes,names,links);
    expect(result.rows.at(-1)).toEqual({position:5,source:{sheet:'西区',row:2},values:{sku:'001',price:'19.90'}});
    for(const bad of [[],[links[0]],links.slice().reverse(),[...links,links[0]],
      [links[0],{...links[1],source:'SKU'}],[links[0],{...links[1],source:'不在表中'}],
      [links[0],{...links[1],sheet:'东区'}],[links[0],{...links[1],extra:true}],Array(2)]) {
      await expect(readExcelWorkbook(bytes,names,bad)).rejects.toThrow(/表头|对应/);
    }
    await expect(readExcelWorkbook(bytes,['东区'],links)).rejects.toThrow(/表头|对应/);
    await expect(readExcelWorkbook(workbook(first,last),names,links)).rejects.toThrow(/表头|对应/);
    const pinned=workbook(first,{...last,data:data.replace('SKU','sku')});
    await expect(readExcelWorkbook(pinned,names,[{...links[1],source:'sku'}])).rejects.toThrow(/表头|对应/);
  });

  it('表头缺失、重复或异名且未确认对应关系时拒绝合并', async () => {
    for (const columns of [['sku', 'Price'], ['sku', 'sku'], ['sku', ' '], ['sku',' price ']]) {
      const data = row(1, text('A1', columns[0]) + text('B1', columns[1])) + row(2, text('A2', '1'));
      const bytes = workbook(first, { ...last, data });
      await expect(readExcelWorkbook(bytes, ['东区', '西区'])).rejects.toThrow(/表头/);
      expect((await readExcelWorkbook(bytes, ['东区'])).rows).toHaveLength(3);
    }
    for (const [left, right] of [['sku', 'ＳＫＵ'], ['商品 编号', '商品  编号'], ['sku', '\u200b']]) {
      const data = row(1, text('A1', left) + text('B1', right)) + row(2, text('A2', '1'));
      const bytes = workbook(first, { ...last, data });
      expect((await readExcelWorkbook(bytes)).sheets[1].headers).toEqual([]);
      await expect(readExcelWorkbook(bytes, ['西区'])).rejects.toThrow(/表头/);
    }
  });

  it('拒绝超出表头的值，允许同一张表中缺失的尾列留空', async () => {
    const extra = { name: '溢出', data: header + row(2, text('C2', '不能忽略')) };
    const bytes = workbook(extra, { ...last, data: header + row(2, text('A2', '007')) });
    await expect(readExcelWorkbook(bytes, ['溢出'])).rejects.toThrow(/溢出.*表头/);
    expect((await readExcelWorkbook(bytes, ['西区'])).rows[0].values).toEqual({ sku: '007', price: '' });
  });

  it('公式、错误、合并单元格和外部实体整本拦截，数值精度不可靠时拒绝导入', async () => {
    for (const cell of ['<c r="A2"><f>1+1</f><v>2</v></c>', '<c r="A2" t="e"><v>#REF!</v></c>']) {
      const bytes = workbook(first, { ...last, data: header + row(2, cell) });
      await expect(readExcelWorkbook(bytes, ['东区'])).rejects.toThrow(/西区.*第 2 行.*(?:公式|错误)/);
    }
    for (const extra of ['<mergeCell ref="A1:B1"/>', '<!ENTITY bad "x">']) {
      await expect(readExcelWorkbook(workbook(first, { ...last, extra }))).rejects.toThrow(/合并|实体/);
    }
    const data = header + row(2, '<c r="A2"><v>1234567890123456</v></c>');
    await expect(readExcelWorkbook(workbook(first, { ...last, data }), ['西区'])).rejects.toThrow(/西区.*第 2 行.*精度/);
  });

  it('在读取前约束文件大小、表数、行列坐标和跨表的稀疏矩形', async () => {
    await expect(readExcelWorkbook(Buffer.alloc(maxWorkbookBytes + 1))).rejects.toThrow(/8 MiB/);
    const tabs = Array.from({ length: 65 }, (_, i) => ({ ...first, name: 'tab' + i }));
    await expect(readExcelWorkbook(workbook(...tabs))).rejects.toThrow(/64/);
    for (const data of ['<row r="0"/>', '<row r="10002"/>', '<row r="10001"/><row/>',
      row(2, '<c r="DY2"/>'), row(2, '<c r="A3"/>'), row(2, '<c r="DX2"/><c/>')]) {
      await expect(readExcelWorkbook(workbook({ ...last, data: header + data }))).rejects.toThrow(/10,000|128/);
    }
    const sparse = header + row(6001, text('DX6001', 'end'));
    await expect(readExcelWorkbook(workbook({ ...first, data: sparse }, { ...last, data: sparse })))
      .rejects.toThrow(/展开/);
  });

  it('拒绝显示值额外补出的编号前后缀、转义文字或前导零，指出来源', async () => {
    for (const format of ['000000', '"SKU-"0', '0"-EU"', '\\S\\K\\U\\-0', '0\\号', '"0"0', '0-0', '0.00;[Red]000.00']) {
      await expect(readExcelWorkbook(styledNumber(format), ['西区'])).rejects.toThrow(/西区.*第 5 行.*显示格式/);
    }
  });

  it('常规金额、小数、条件、颜色、百分比与指数格式保留底值', async () => {
    for (const format of ['General', '0.00', '#,##0.00', '"¥"#,##0.00;[Red](#,##0.00);"-";@',
      '[>=100]#,##0.00;0.0000', '0.00E+00', '0.00%', '0.00_);[Red]\\(0.00\\)']) {
      const batch = await readExcelWorkbook(styledNumber(format), ['西区']);
      expect(batch.rows.at(-1)?.values.sku, format).toBe('7');
    }
  });

  it('XML 注释里的行、列、公式、工作表和关系不是业务数据', async () => {
    const files = unzipSync(workbook(first, { ...last, data: last.data + '<!-- <row r="2000"><c r="A2000"><f/></c></row> -->' }));
    for (const path of ['xl/workbook.xml', 'xl/_rels/workbook.xml.rels']) {
      files[path] = strToU8(new TextDecoder().decode(files[path]) + '<!-- <sheet name="note" r:id="r0"/> -->');
    }
    const parsed = await readExcelWorkbook(Buffer.from(zipSync(files)), ['西区']);
    expect(parsed.rows).toEqual((await readExcelWorkbook(workbook(last))).rows);
  });

  it('说明页首格数字不可靠时禁选该表，其他工作表可正常核对', async () => {
    const notes = { name: '说明', data: row(1, '<c r="A1"><v>1234567890123456</v></c>') + row(2, text('A2', '备注')) };
    const bytes = workbook(notes, last);
    expect((await readExcelWorkbook(bytes)).sheets[0]).toEqual({ name: '说明', rows: 1, headers: [] });
    expect((await readExcelWorkbook(bytes, ['西区'])).rows).toEqual((await readExcelWorkbook(workbook(last))).rows);
    await expect(readExcelWorkbook(bytes, ['说明'])).rejects.toThrow(/说明.*第 1 行/);
    await expect(readExcelWorkbook(workbook(notes))).rejects.toThrow(/说明.*第 1 行/);
  });

  it('按选择合计 10,000 条，未选择工作表不占额度', async () => {
    const tab = (name: string, size: number) => ({ name, data: header + row(size + 1, text('A' + (size + 1), name)) });
    const bytes = workbook(tab('A', 5000), tab('B', 5000), tab('C', 1));
    await expect(readExcelWorkbook(bytes, ['A', 'B', 'C'])).rejects.toThrow(/合计.*10,000/);
    const { rows } = await readExcelWorkbook(bytes, ['B', 'A']);
    expect(rows).toHaveLength(10_000);
    expect(rows.at(-1)).toMatchObject({ position: 10_001, source: { sheet: 'B', row: 5001 } });
  });
});

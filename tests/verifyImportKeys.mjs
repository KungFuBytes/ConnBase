// node tests/verifyImportKeys.mjs — Chromium, with the Electron import/export bridge simulated.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { build } from 'vite';

const entry = resolve('tests/importKeysHarness.tsx');
const { output } = await build({
  logLevel: 'error', build: { write: false, rollupOptions: { input: entry } },
  plugins: [{
    name: 'import-keys-harness',
    resolveId: id => id === entry ? id : undefined,
    load: id => id !== entry ? undefined : `
      import { useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import '../src/renderer/index.css';
      import { ImportModal } from '../plugins/workbenches/data/src/renderer/components/modals/ImportModal';
      window.nexusApi = { io: { importData: window.doImport, exportData: window.doExport } };
      function App() {
        const [target, setTarget] = useState(null);
        window.show = setTarget;
        return target && <ImportModal {...target} open onImported={() => window.imported++} onClose={() => setTarget(null)} />;
      }
      createRoot(document.getElementById('root')).render(<App />);
    `,
  }],
});
const target = { dbType: 'sqlite', database: 'main', connectionId: 'local', tableOrCollection: 'items' };
const primary = { kind: 'primary' };
const unique = { kind: 'unique', index: 'idx_shop_sku' };
const keys = [{ index: unique.index, fields: ['shop', 'sku'] }];
const columns = ['id', 'shop', 'sku', 'qty', 'memo'].map(name => ({
  name, type: name === 'id' || name === 'qty' ? 'INTEGER' : 'TEXT',
  primaryKey: name === 'id', nullable: false, defaultValue: null,
}));
const mapping = columns.map(({ name }) => ({ source: name, target: name, conversion: 'preserve' }));
const sample = [{ position: 2, values: { id: '123', shop: 'east', sku: '001', qty: '8', memo: 'new' } }];
const preview = { token: 'preview', total: 1, uniqueKeys: keys, columns, mapping, sample };
const changed = {
  status: 'changed', position: 2, matchValues: { id: 123 },
  cells: [{ field: 'qty', original: 1, proposed: 8 }, { field: 'memo', original: 'old', proposed: 'new' }],
};
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ offline: true, viewport: { width: 860, height: 640 } });
  page.setDefaultTimeout(6000);
  const requests = [], reports = [], errors = [];
  let response;
  page.on('pageerror', error => errors.push(error.message));
  await page.exposeFunction('doImport', req => { requests.push(req); return response; });
  await page.exposeFunction('doExport', req => { reports.push(req); return { success: true, filePath: 'report.xlsx' }; });
  await page.route('http://localhost/', route => route.fulfill({
    contentType: 'text/html', body: '<!doctype html><html lang="zh-CN"><body><div id="root"></div></body></html>',
  }));
  await page.goto('http://localhost/');
  await page.evaluate(() => { window.imported = 0; });
  await page.addStyleTag({ content: output.find(item => item.fileName.endsWith('.css')).source });
  await page.addScriptTag({ type: 'module', content: output.find(item => item.isEntry).code });
  await page.waitForFunction(() => typeof window.show === 'function');
  const dialog = page.getByRole('dialog');
  const button = name => page.getByRole('button', { name, exact: true });
  const click = name => button(name).click();
  const field = name => page.getByLabel(name, { exact: true });
  const match = field('匹配键');
  const open = async (format, data = preview, props = {}) => {
    await page.evaluate(input => window.show(input), { ...target, ...props });
    await page.getByLabel('源文件格式').selectOption(format);
    if (props.readOnly) assert.ok(await page.getByLabel('导入方式').isDisabled());
    if (!props.readOnly && format !== 'xlsx') await page.getByLabel('导入方式').selectOption('update');
    response = { success: true, preview: data, filePath: 'items.' + format };
    await click('选择文件并预览');
    await button('核对差异').waitFor();
    const request = requests.shift();
    assert.equal(request.format, format);
    assert.equal(request.mode, 'update');
    assert.ok(!Object.hasOwn(request, 'match'));
  };
  const idle = () => page.waitForFunction(() => !document.querySelector('dialog button[aria-busy="true"]'));
  const cancelUpdate = async (token, position, checkbox) => {
    const imported = await page.evaluate(() => window.imported);
    response = { success: false, canceled: true };
    await click('确认更新 1 条');
    await idle();
    const request = requests.shift();
    assert.equal(request.action, 'update');
    assert.equal(request.token, token);
    assert.deepEqual(request.selection, [{ position, fields: ['qty'] }]);
    assert.equal(await page.evaluate(() => window.imported), imported);
    assert.ok(await checkbox.isChecked());
    assert.ok(await button('确认更新 1 条').isEnabled());
    assert.equal(await dialog.getByRole('alert').count(), 0);
  };
  await open('csv');
  assert.equal(await match.count(), 1);
  assert.equal(await match.inputValue(), 'primary');
  response = { success: true, review: { token: 'primary', rows: [changed], match: primary } };
  await click('核对差异');
  await page.getByRole('cell', { name: 'id=123' }).waitFor();
  assert.deepEqual(requests.shift().match, primary);
  const csvQty = field('第 2 行 qty');
  await csvQty.check();
  await cancelUpdate('primary', 2, csvQty);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  const source = (sheet, row) => ({ sheet, row });
  const sheetPreview = { ...preview, selectedSheets: ['调价'], total: 4,
    sample: [2, 3, 4, 5].map(position => ({ ...sample[0], position, source: source('调价', position) })) };
  await open('xlsx', sheetPreview);
  const sampleChoice = field('切换预览记录');
  assert.equal(await sampleChoice.locator('option').first().innerText(), '调价 · 第 2 行');
  assert.equal(await button('重新选择工作表').count(), 0);
  const qty = field('qty 的转换方式');
  const sku = field('sku 的转换方式');
  const skipId = field('id 的目标字段');
  const compare = button('核对差异');
  await sku.selectOption('integer');
  assert.ok(await match.isEnabled());
  const chooseUnique = () => match.selectOption({ label: '唯一索引 · ' + unique.index });
  await chooseUnique();
  assert.match(await dialog.innerText(), /匹配列.*shop、sku/);
  assert.equal(await skipId.inputValue(), '0');
  assert.ok(await compare.isDisabled());
  await page.getByRole('alert').filter({ hasText: /主键.*跳过|跳过.*主键/ }).waitFor();
  await skipId.selectOption('skip');
  assert.ok(await compare.isDisabled());
  assert.equal(await sku.inputValue(), 'integer');
  assert.ok(await sku.locator('option[value="integer"]').isDisabled());
  assert.ok(await sku.locator('option[value="empty-null"]').isDisabled());
  await sku.selectOption('text');
  await qty.selectOption('integer');
  assert.ok(await compare.isEnabled());
  const shop = field('shop 的目标字段');
  await shop.selectOption('skip');
  assert.ok(await compare.isDisabled());
  await shop.selectOption('1');
  await match.selectOption('primary');
  assert.ok(await compare.isDisabled());
  await chooseUnique();
  const bySku = { ...changed, matchValues: { shop: 'east', sku: '001' } };
  const duplicates = [3, 4].map(position => ({
    position, matchValues: { shop: 'west', sku: '002' }, status: 'duplicate', cells: [],
  }));
  const review = { token: 'review', match: unique, rows: [
    bySku, ...duplicates, { position: 5, matchValues: { shop: 'west', sku: '' }, status: 'missing', cells: [] },
  ].map(row => ({ ...row, source: source('调价', row.position) })) };
  response = { success: true, review };
  await click('核对差异');
  await page.getByRole('cell', { name: /shop="east".*sku="001"/ }).waitFor();
  assert.match(await dialog.innerText(), /唯一索引 · idx_shop_sku/);
  const selected = requests.shift();
  assert.equal(selected.action, 'compare');
  assert.deepEqual(selected.match, unique);
  assert.equal(selected.token, 'preview');
  assert.deepEqual(selected.mapping, [
    { ...mapping[0], target: null }, mapping[1], { ...mapping[2], conversion: 'text' },
    { ...mapping[3], conversion: 'integer' }, mapping[4],
  ]);
  assert.equal(await page.getByRole('cell', { name: '重复匹配键', exact: true }).count(), 2);
  assert.equal(await page.getByRole('cell', { name: '缺少匹配键', exact: true }).count(), 1);
  assert.equal(await page.getByRole('checkbox', { name: /第 [345] 行/ }).count(), 0);
  const selection = [{ position: 2, fields: ['qty'] }];
  await field('调价 · 第 2 行 qty').check();
  assert.ok(!await field('调价 · 第 2 行 memo').isChecked());
  response = { success: true, review: { ...review, token: 'rechecked' } };
  await click('复核已选');
  await idle();
  const recheck = requests.shift();
  assert.equal(recheck.action, 'recheck');
  assert.equal(recheck.token, 'review');
  assert.deepEqual(recheck.selection, selection);
  assert.ok(!Object.hasOwn(recheck, 'match'));
  await click('导出差异报告');
  await idle();
  const report = reports.shift();
  assert.equal(report.scope, 'review');
  assert.equal(report.format, 'xlsx');
  assert.equal(report.token, 'rechecked');
  assert.deepEqual(report.selection, selection);
  response = { success: true, importedCount: 1 };
  await click('确认更新 1 条');
  await dialog.waitFor({ state: 'hidden' });
  const update = requests.shift();
  assert.equal(update.action, 'update');
  assert.equal(update.token, 'rechecked');
  assert.deepEqual(update.selection, selection);
  assert.ok(!Object.hasOwn(update, 'match'));
  assert.equal(await page.evaluate(() => window.imported), 1);

  await page.evaluate(() => { document.documentElement.dataset.cbTheme = 'dark'; });
  await page.setViewportSize({ width: 390, height: 475 });
  const longTable = 'items_'.repeat(24);
  const longIndex = 'index_'.repeat(30);
  const longSku = '001'.repeat(80);
  await open('json', { ...preview, mapping: mapping.slice(1), uniqueKeys: [{ ...keys[0], index: longIndex }] },
    { tableOrCollection: longTable, readOnly: true });
  assert.ok(await compare.isDisabled());
  await match.selectOption('unique:' + longIndex);
  assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth));
  response = { success: true, review: {
    token: 'readonly', match: { kind: 'unique', index: longIndex },
    rows: [{ ...bySku, matchValues: { shop: 'east', sku: longSku } }],
  } };
  await click('核对差异');
  await field('勾选所有 qty').check();
  assert.equal(requests.shift().match.index, longIndex);
  assert.ok(await button('确认更新 1 条').isDisabled());
  const text = await dialog.innerText();
  for (const value of [longTable, longIndex, longSku, '只读']) assert.ok(text.includes(value));
  assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth));
  await click('导出差异报告');
  await idle();
  assert.deepEqual(reports.shift().selection, selection);
  assert.equal(requests.length, 0);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await open('csv', { ...preview, uniqueKeys: [], uniqueKeyError: '当前连接无法核验唯一索引。' });
  assert.equal(await match.inputValue(), 'primary');
  assert.ok(await match.isDisabled());
  assert.ok(await compare.isEnabled());
  assert.match(await dialog.innerText(), /当前连接无法核验唯一索引/);
  await click('重新选择');
  response = { success: true, preview };
  await click('选择文件并预览');
  await chooseUnique();
  await skipId.selectOption('skip');
  await click('重新选择');
  await click('选择文件并预览');
  assert.equal(await match.inputValue(), 'primary');
  assert.equal(await skipId.inputValue(), '0');
  await click('取消');
  await dialog.waitFor({ state: 'hidden' });
  // A response that changed the reviewed identity must not expose an update action.
  for (const invalid of [
    { ...review, match: primary },
    { ...review, rows: [{ ...bySku, cells: [{ field: 'sku', original: '001', proposed: '007' }] }] },
    { ...review, rows: [{ ...bySku, cells: [{ field: 'id', original: 123, proposed: 124 }] }] },
  ]) {
    requests.length = 0;
    await open('json');
    await chooseUnique();
    await skipId.selectOption('skip');
    response = { success: true, review: invalid };
    await click('核对差异');
    await page.getByRole('alert').filter({ hasText: '重新选择文件' }).waitFor();
    assert.equal(await page.getByRole('button', { name: /确认更新/ }).count(), 0);
    await click('取消');
    await dialog.waitFor({ state: 'hidden' });
  }
  // Both sheets start at physical row 2. Only the host's batch position is
  // used for selection and submission. Click order must not change that order.
  const headers = mapping.map(m => m.source);
  const east = '华东', west = '华西_' + '报价单'.repeat(8);
  const book = { token: 'catalog', sheets: [
    { name: '说明', rows: 1, headers: [] },
    { name: '模板', rows: 0, headers },
    { name: east, rows: 2, headers },
    { name: west, rows: 2, headers },
    { name: '异序', rows: 1, headers: [...headers].reverse() },
    { name: '缺列', rows: 1, headers: headers.slice(1) },
    { name: '异名', rows: 2, headers: [...headers.slice(2), '来源甲', '来源乙'] },
    { name: '分店', rows: 1, headers: ['分店编号', ...headers.slice(1)] },
    { name: '全年', rows: 9999, headers },
  ] };
  const excel = { ...target, schema: undefined, format: 'xlsx' };
  const choose = name => field('选择工作表 ' + name);
  const sheetButton = button('预览所选工作表');
  const catalog = { success: true, workbook: book, filePath: 'prices.xlsx' };
  const startBook = async () => {
    await page.evaluate(input => window.show(input), target);
    await field('源文件格式').selectOption('xlsx');
    response = catalog;
    await click('选择文件并预览');
    await sheetButton.waitFor();
    assert.deepEqual(requests.shift(), { ...excel, action: 'preview', mode: 'update' });
    assert.ok(await sheetButton.isDisabled());
    assert.equal(await dialog.locator('input:checked').count(), 0);
  };
  const close = async () => {
    await click('取消');
    await dialog.waitFor({ state: 'hidden' });
  };
  const fits = () => dialog.evaluate(node => [node, node.querySelector('.cbui-dialog-body')]
    .every(el => el.scrollWidth <= el.clientWidth));
  const paired = { ...preview, token: 'paired', selectedSheets: [east, west], columnLinks: [], total: 4,
    sample: [east, east, west, west].map((sheet, i) => ({
      ...sample[0], position: i + 2, source: source(sheet, i % 2 + 2),
    })) };
  const pairedReview = { token: 'paired-review', match: primary, rows: paired.sample.map(({ position, source }, i) =>
    i % 2 ? { status: 'duplicate', matchValues: { id: 333 }, cells: [], position, source }
      : { ...changed, matchValues: { id: 120 + i }, position, source }) };
  requests.length = 0;
  await startBook();
  assert.ok(await choose('说明').isDisabled());
  assert.ok(await choose('模板').isDisabled());
  assert.match(await dialog.innerText(), /空表或表头无效/);
  assert.match(await dialog.innerText(), /仅有表头/);
  await choose(west).focus();
  await page.keyboard.press('Space');
  assert.ok(await sheetButton.isEnabled());
  await choose('异序').check();
  await dialog.getByText(/同名列已自动对齐/).waitFor();
  assert.ok(await sheetButton.isEnabled());
  await choose('异序').uncheck();
  await choose('缺列').check();
  await page.getByRole('alert').filter({hasText:'列数不同'}).waitFor();
  assert.ok(await sheetButton.isDisabled());
  await choose('缺列').uncheck();
  await choose('全年').check();
  await page.getByRole('alert').filter({ hasText: '10,000' }).waitFor();
  assert.ok(await sheetButton.isDisabled());
  assert.ok(await fits());
  await choose('全年').uncheck();
  response = { success: true, preview: { ...preview, token: 'west', total: 2, selectedSheets: [west], columnLinks: [],
    sample: paired.sample.slice(2).map((row, i) => ({ ...row, position: i + 2 })) } };
  await sheetButton.click();
  await compare.waitFor();
  assert.deepEqual(requests.shift(), { ...excel, action: 'sheets', token: 'catalog', sheets: [west], columnLinks: [] });
  assert.ok(await fits());
  await chooseUnique();
  await skipId.selectOption('skip');
  await qty.selectOption('integer');
  await click('重新选择工作表');
  assert.ok(await sheetButton.isDisabled());
  assert.equal(await dialog.locator('input:checked').count(), 0);
  await choose(west).check();
  await choose(east).check();
  response = { success: true, preview: paired };
  await sheetButton.click();
  await compare.waitFor();
  assert.deepEqual(requests.shift(), { ...excel, action: 'sheets', token: 'west', sheets: [east, west], columnLinks: [] });
  assert.equal(await match.inputValue(), 'primary');
  assert.equal(await skipId.inputValue(), '0');
  assert.equal(await qty.inputValue(), 'preserve');
  assert.deepEqual(await sampleChoice.locator('option').allTextContents(),
    [east + ' · 第 2 行', east + ' · 第 3 行', west + ' · 第 2 行', west + ' · 第 3 行']);
  await sampleChoice.selectOption('2');
  assert.ok(await fits());
  response = { success: true, review: pairedReview };
  await compare.click();
  const eastQty = field(east + ' · 第 2 行 qty');
  const westQty = field(west + ' · 第 2 行 qty');
  await westQty.check();
  assert.ok(!await eastQty.isChecked());
  assert.deepEqual(requests.shift(), { ...excel, action: 'compare', token: 'paired', mapping, match: primary });
  assert.equal(await page.getByRole('cell', { name: '重复匹配键', exact: true }).count(), 2);
  assert.equal(await page.getByRole('checkbox', { name: /第 3 行/ }).count(), 0);
  assert.ok(await fits());
  await click('导出差异报告');
  await idle();
  assert.deepEqual(reports.shift().selection, [{ position: 4, fields: ['qty'] }]);
  await cancelUpdate('paired-review', 4, westQty);
  assert.ok(!await eastQty.isChecked());
  response = { success: true, importedCount: 1 };
  await click('确认更新 1 条');
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(requests.shift(), { ...excel, action: 'update', token: 'paired-review',
    selection: [{ position: 4, fields: ['qty'] }] });
  assert.equal(await page.evaluate(() => window.imported), 2);

  const linkField = i => field('异名 中对应「' + headers[i] + '」的列');
  const columnLinks = ['来源乙','来源甲'].map((source,i) => ({sheet:'异名',header:headers[i],source}));
  for (const tampered of [true,false]) {
    await startBook();
    await choose('异名').check();
    await choose(east).check();
    assert.ok(await sheetButton.isDisabled());
    await linkField(0).selectOption({label:'来源乙'});
    assert.ok(await linkField(1).locator('option',{hasText:'来源乙'}).isDisabled());
    assert.ok(await sheetButton.isDisabled());
    await choose(east).uncheck();
    await choose(east).check();
    assert.equal(await linkField(0).inputValue(),'');
    await linkField(0).selectOption({label:'来源乙'});
    await linkField(1).selectOption({label:'来源甲'});
    assert.ok(await fits());
    await choose('分店').check();
    assert.ok(await sheetButton.isDisabled());
    await field('待核对工作表').selectOption('分店');
    await field('分店 中对应「id」的列').selectOption('分店编号');
    assert.ok(await sheetButton.isEnabled());
    await field('待核对工作表').selectOption('异名');
    assert.equal(await linkField(0).inputValue(),'来源乙');
    await choose('分店').uncheck();
    const names=[east,'异名'];
    response = {success:true,preview:{...paired,selectedSheets:names,
      columnLinks:tampered?columnLinks.map((v,i)=>({...v,source:columnLinks[1-i].source})):columnLinks,
      sample:paired.sample.map((v,i)=>i<2?v:{...v,source:source('异名',i)})}};
    await sheetButton.click();
    if (tampered) await page.getByRole('alert').filter({ hasText: '所选范围不符' }).waitFor();
    else {
      await compare.waitFor();
      await dialog.getByText('已确认的异名列 · 2 列',{exact:true}).click();
      assert.match(await dialog.innerText(), /来源乙.*→/);
    }
    assert.deepEqual(requests.shift(),{...excel,action:'sheets',token:'catalog',sheets:names,columnLinks});
    await close();
  }

  for (const invalid of [
    { ...paired, columnLinks: undefined },
    { ...paired, token: book.token }, { ...paired, selectedSheets: [west, east] }, { ...paired, total: 5 },
    { ...paired, mapping: [...mapping].reverse() },
    { ...paired, sample: paired.sample.map((v, i) => i === 2 ? { ...v, source: source(west, 4) } : v) },
  ]) {
    await startBook();
    await choose(east).check();
    await choose(west).check();
    response = { success: true, preview: invalid };
    await sheetButton.click();
    await page.getByRole('alert').filter({ hasText: '所选范围不符' }).waitFor();
    assert.equal(requests.shift().action, 'sheets');
    assert.equal(await compare.count(), 0);
    await close();
  }
  await startBook();
  await choose(east).check();
  await choose(west).check();
  response = { success: true, preview: paired };
  await sheetButton.click();
  await compare.waitFor();
  assert.equal(requests.shift().action, 'sheets');
  response = { success: true, review: { ...pairedReview, rows: pairedReview.rows.map((v, i) =>
    i === 2 ? { ...v, position: 2, source: source(east, 2) } : v) } };
  await compare.click();
  await page.getByRole('alert').filter({ hasText: '重新选择文件' }).waitFor();
  assert.equal(await westQty.count(), 0);
  assert.equal(requests.shift().action, 'compare');
  await close();
  await startBook();
  await choose(east).check();
  await click('重新选择文件');
  assert.equal(await choose(east).count(), 0);
  response = { success: true, preview: sheetPreview, filePath: 'single.xlsx' };
  await click('选择文件并预览');
  await compare.waitFor();
  assert.equal(requests.shift().action, 'preview');
  assert.equal(await button('重新选择工作表').count(), 0);
  await close();
  await startBook();
  await choose(east).check();
  let finish;
  response = new Promise(resolve => { finish = resolve; });
  await sheetButton.click();
  assert.ok(await choose(east).isDisabled());
  await page.evaluate(input => window.show(input), { ...target, tableOrCollection: 'next_items' });
  await field('源文件格式').waitFor();
  finish({ success: true, preview: paired });
  await idle();
  assert.equal(requests.shift().action, 'sheets');
  assert.equal(await compare.count(), 0);
  assert.equal(await field('源文件格式').inputValue(), 'csv');
  await close();
  assert.equal(requests.length, 0);
  assert.deepEqual(errors, []);
  console.log('PASS — import keys, single and multi-sheet selection, batch row identities, review, update, export and stale results');
} finally {
  await browser.close();
}

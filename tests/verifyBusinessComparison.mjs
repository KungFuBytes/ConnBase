// Offline Chromium against the desktop comparison dialog. Only the Electron bridge is simulated.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { build } from 'vite';

const entry = resolve('tests/businessComparisonHarness.tsx');
const bundle = await build({
  logLevel: 'error', build: { write: false, rollupOptions: { input: entry } },
  plugins: [{
    name: 'business-comparison',
    resolveId: id => id === entry ? id : undefined,
    load: id => id !== entry ? undefined : `
      import { createRoot } from 'react-dom/client';
      import '../src/renderer/index.css';
      import { LargeComparisonDialog } from '../plugins/workbenches/data/src/renderer/components/workbench/LargeComparisonDialog';
      import { useAppStore } from '../src/renderer/store/useAppStore';
      const conn = id => ({ id, type: 'postgresql', name: id, env: 'dev', updatedAt: '1' });
      const endpoint = (connectionId, table) => ({
        connectionId, connectionName: connectionId, database: 'shop', schema: 'public', table, dialect: 'postgresql',
      });
      const reconnect = window.reconnect = () => useAppStore.setState({
        connections: [conn('left'), conn('right')],
        statuses: { left: { status: 'connected' }, right: { status: 'connected' } },
      });
      reconnect();
      window.nexusApi = {
        sql: { getSchemaTree: async () => ({ databases: [] }) },
        io: {
          compareRows: window.compare, cancelJob: window.stopJob,
          onProgress: listener => { window.reportProgress = listener; return () => { delete window.reportProgress; }; },
        },
      };
      const root = createRoot(document.getElementById('root'));
      const close = () => root.unmount();
      root.render(<LargeComparisonDialog left={endpoint('left','source')} right={endpoint('right','target')}
        onBack={close} onClose={close} />);
    `,
  }],
});
const option = {
  leftIndex: 'ux_left_' + 'long'.repeat(14), rightIndex: 'ux_right_' + 'long'.repeat(13), fields: ['shop', 'sku'],
};
const choices = { kind: 'keys', stamp: 'b'.repeat(64), options: [option] };
const unique = { kind: 'unique', ...option, stamp: choices.stamp };
const names = { kind: 'names' };
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ offline: true, viewport: { width: 960, height: 680 } });
  page.setDefaultTimeout(8000);
  const requests = [], responses = [], canceled = [], errors = [];
  let releasing;
  const defer = () => {
    let finish;
    const promise = new Promise(resolve => { finish = resolve; });
    return { promise, finish };
  };
  page.on('pageerror', error => errors.push(error.message));
  await page.exposeFunction('compare', request => {
    requests.push(request);
    if (request.action === 'release') return releasing?.promise ?? { kind: 'released' };
    if (releasing) return { kind: 'error', message: '当前窗口已有对比任务，请先停止。' };
    return responses.shift();
  });
  await page.exposeFunction('stopJob', id => canceled.push(id));
  await page.route('http://localhost/', route => route.fulfill({
    contentType: 'text/html', body: '<!doctype html><html lang="zh-CN"><body><div id="root"></div></body></html>',
  }));
  await page.goto('http://localhost/');
  for (const item of bundle.output) {
    if (item.fileName.endsWith('.css')) await page.addStyleTag({ content: item.source });
    if (item.type === 'chunk' && item.isEntry) await page.addScriptTag({ content: item.code, type: 'module' });
  }
  const dialog = page.getByRole('dialog', { name: '大表全量对比' });
  const button = name => dialog.getByRole('button', { name, exact: true });
  const click = name => button(name).click();
  const field = name => dialog.getByLabel(name, { exact: true });
  const match = field('全表匹配键');
  const fits = () => dialog.evaluate(el => [el, el.querySelector('.cbui-dialog-body')].every(n => n.scrollWidth <= n.clientWidth));
  await dialog.waitFor();
  assert.equal(await match.count(), 1);
  assert.equal(await match.inputValue(), 'primary');
  assert.equal(requests.length, 0);
  responses.push(choices);
  await click('加载业务键');
  await match.selectOption('unique:0');
  const { requestId, ...load } = requests.shift();
  assert.match(requestId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(load, { action: 'keys', mapping: names,
    left: { connectionId: 'left', table: 'source', schema: 'public', database: 'shop' },
    right: { connectionId: 'right', table: 'target', schema: 'public', database: 'shop' },
  });
  assert.equal(requests.length, 0);
  const before = await dialog.innerText();
  for (const detail of [option.leftIndex, option.rightIndex, 'shop、sku', '参数查询', '跨连接', '确认']) {
    assert.ok(before.includes(detail), detail);
  }
  assert.ok(await fits());
  const report = { kind: 'report', token: 'report', match: unique, keys: option.fields, mapping: names,
    fields: ['qty', 'note'], ignored: [], excluded: [], sync: { production: false },
    counts: { left: 1, right: 1, changed: 1, same: 0 }, leftRows: 2, rightRows: 2,
  };
  responses.push({ ...report, match: { ...unique, stamp: 'old' } });
  await click('开始全表对比');
  await dialog.getByRole('alert').filter({ hasText: '匹配键' }).waitFor();
  const compare = requests.shift();
  assert.deepEqual(compare.match, unique);
  assert.deepEqual(compare.mapping, names);
  assert.deepEqual(compare.ignored, []);
  assert.deepEqual(compare.left, load.left);
  assert.deepEqual(compare.right, load.right);
  assert.equal(requests.shift().action, 'release');
  const key = { shop: 'A', sku: '0'.repeat(167) + '1' };
  const leftKey = { shop: 'A', sku: '002' }, rightKey = { shop: 'A', sku: '003' };
  const difference = { kind: 'page', page: 1, matched: 3, rows: [
    { status: 'left', key: leftKey, left: { ...leftKey, qty: 4, note: 'only-left' }, different: [] },
    { status: 'right', key: rightKey, right: { ...rightKey, qty: 7, note: 'only-right' }, different: [] },
    { status: 'changed', key, left: { ...key, qty: 8, note: 'new' }, right: { ...key, qty: 3, note: 'keep' },
      different: ['qty', 'note'] },
  ], rowIds: [null, null, 'r3'] };
  const compareNow = () => click('开始全表对比');
  const sync = field('同步 ' + JSON.stringify(key));
  await page.evaluate(() => { document.documentElement.dataset.cbTheme = 'dark'; });
  await page.setViewportSize({ width: 380, height: 570 });
  responses.push(report, { ...difference, rowIds: ['insert', null, 'r3'] });
  await compareNow();
  await dialog.getByRole('alert').filter({ hasText: '差异页' }).waitFor();
  assert.equal(await dialog.getByRole('checkbox').count(), 0);
  const run = async () => {
    responses.push(report, difference);
    await compareNow();
    await sync.waitFor();
  };
  await run();
  assert.equal(await dialog.getByRole('checkbox').count(), 1);
  assert.equal(await dialog.getByRole('columnheader', { name: '业务键' }).count(), 1);
  assert.doesNotMatch(await dialog.innerText(), /无此主键|整行新增/);
  assert.ok(await fits());
  await click('选择本页');
  assert.ok(await sync.isChecked());
  for (const name of ['shop', 'sku', 'id']) assert.equal(await field('更新字段 ' + name).count(), 0);
  await field('更新字段 note').uncheck();
  const exportFormat = field('差异导出格式');
  assert.equal(await exportFormat.inputValue(), 'json');
  await exportFormat.selectOption('xlsx');
  const excel = button('导出匹配差异 Excel (3)');
  assert.match(await dialog.innerText(), /每个字段一行.*32 MiB.*所有匹配页.*忽略同步勾选.*明文/);
  assert.ok(await fits());
  for (const unexpected of [
    { kind: 'export', rows: 3 },
    { kind: 'export', rows: 3, format: 'json' },
    { kind: 'export', rows: 6, format: 'xlsx' },
  ]) {
    responses.push(unexpected);
    await excel.click();
    await dialog.getByRole('alert').filter({ hasText: '导出格式或记录数' }).waitFor();
    assert.doesNotMatch(await dialog.innerText(), /已导出/);
  }
  responses.push({ kind: 'error', message: 'Excel 报告超过 32 MiB，请缩小范围。' });
  await excel.click();
  await dialog.getByRole('alert').filter({ hasText: '超过 32 MiB' }).waitFor();
  const pendingExport = defer();
  responses.push(pendingExport.promise);
  await excel.click();
  assert.ok(await exportFormat.isDisabled());
  await click('停止任务');
  pendingExport.finish({ kind: 'canceled' });
  await dialog.getByText('操作已取消。').waitFor();
  assert.equal(canceled.at(-1), requests.at(-1).requestId);
  assert.doesNotMatch(await dialog.innerText(), /已导出/);
  responses.push({ kind: 'export', rows: 3, format: 'xlsx' });
  await excel.focus();
  await page.keyboard.press('Enter');
  await dialog.getByText('已导出 3 条差异。').waitFor();
  const { requestId: exportId, ...allDifferences } = requests.at(-1);
  assert.ok(exportId);
  assert.deepEqual(allDifferences, { action: 'export', token: 'report', format: 'xlsx', filter: 'differences', query: '' });
  assert.ok(await sync.isChecked());
  assert.ok(!await field('更新字段 note').isChecked());
  const plan = { kind: 'syncPreview', approval: 'approval', production: false, expiresAt: Date.now() + 180000,
    fields: ['qty'], insert: 0, update: 1, rows: [{ id: 'r3', action: 'update', fields: ['qty'] }] };
  for (const bad of [
    { ...plan, insert: 1, update: 0, rows: [{ id: 'r3', action: 'insert', fields: ['qty'] }] },
    { ...plan, rows: [{ id: 'r3', action: 'update', fields: ['sku'] }] },
  ]) {
    responses.push(bad);
    await click('预览同步');
    await dialog.getByRole('alert').filter({ hasText: '同步预览' }).waitFor();
    assert.equal(await button('确认同步 1 行').count(), 0);
  }
  responses.push(plan);
  await click('预览同步');
  const confirmation = field('已核对右方目标、业务键和写入值');
  await confirmation.waitFor();
  const preview = requests.at(-1);
  assert.deepEqual(preview.selected, ['r3']);
  assert.deepEqual(preview.fields, ['qty']);
  const details = await dialog.innerText();
  for (const part of [option.leftIndex, option.rightIndex, '完整业务键 ' + JSON.stringify(key)]) assert.ok(details.includes(part));
  assert.doesNotMatch(details, /仅左方整行新增/);
  assert.deepEqual(await dialog.getByRole('table', { name: '同步写入值' }).locator('td').allTextContents(), ['qty', '3', '8']);
  assert.ok(await fits());
  await confirmation.focus();
  await page.keyboard.press('Space');
  responses.push({ kind: 'synced', insert: 0, update: 1 });
  await click('确认同步 1 行');
  await dialog.getByText(/已同步 1 行 · 新增 0 · 更新 1/).waitFor();
  assert.equal(requests.filter(req => req.action === 'syncApply').length, 1);
  assert.equal(requests.at(-1).action, 'release');
  assert.equal(await sync.count(), 0);
  await run();
  await sync.check();
  const pick = () => click('选择忽略列');
  const ignored = name => field('忽略列 ' + name);
  const pendingFields = defer();
  responses.push(pendingFields.promise);
  await pick();
  assert.ok(await match.isDisabled());
  await click('停止任务');
  pendingFields.finish({ kind: 'fields', fields: ['old'] });
  await dialog.getByText('操作已取消。').waitFor();
  assert.equal(canceled.at(-1), requests.at(-1).requestId);
  assert.equal(await ignored('old').count(), 0);
  assert.ok(await sync.isChecked());
  for (const invalid of [['sku'], ['note', 'note']]) {
    responses.push({ kind: 'fields', fields: invalid });
    await pick();
    await dialog.getByRole('alert').filter({ hasText: '忽略列列表无效' }).waitFor();
    assert.ok(await sync.isChecked());
  }
  responses.push({ kind: 'fields', fields: report.fields });
  await pick();
  const { requestId: fieldsId, ...fetchFields } = requests.at(-1);
  assert.ok(fieldsId);
  assert.deepEqual(fetchFields, { action: 'fields', left: load.left, right: load.right, match: unique, mapping: names });
  for (const name of ['shop', 'sku', 'id']) assert.equal(await ignored(name).count(), 0);
  assert.ok(await sync.isChecked());
  await ignored('note').focus();
  await page.keyboard.press('Space');
  // Wait for the keyboard change before checking the asynchronous exposed IPC call.
  await dialog.getByText(/已忽略 1 列：note/).waitFor();
  assert.equal(requests.at(-1).action, 'release');
  assert.equal(await sync.count(), 0);
  assert.ok(await fits());
  const ignoreNote = { ...report, fields: ['qty'], ignored: ['note'] };
  responses.push(ignoreNote, difference);
  await compareNow();
  await dialog.getByRole('alert').filter({ hasText: '差异页' }).waitFor();
  assert.doesNotMatch(await dialog.innerText(), /only-right|only-left/);
  responses.push(ignoreNote, { ...difference, rows: difference.rows.map(row => ({
    ...row, different: row.different.filter(f => f !== 'note'),
    left: row.left && { ...row.key, qty: row.left.qty }, right: row.right && { ...row.key, qty: row.right.qty },
  })) });
  await compareNow();
  await sync.check();
  assert.deepEqual(requests.findLast(req => req.action === 'compare').ignored, ['note']);
  assert.equal(await field('更新字段 note').count(), 0);
  assert.ok(await field('更新字段 qty').isChecked());
  assert.ok(await fits());
  responses.push({ kind: 'export', rows: 3, format: 'xlsx' });
  await excel.click();
  await dialog.getByText('已导出 3 条差异。').waitFor();
  assert.equal(requests.at(-1).token, ignoreNote.token);
  responses.push({ ...plan, rows: [{ ...plan.rows[0], ignoredValues: { note: 'hidden' } }] });
  await click('预览同步');
  await dialog.getByRole('alert').filter({ hasText: '同步预览' }).waitFor();
  responses.push(plan);
  await click('预览同步');
  await confirmation.waitFor();
  assert.deepEqual(requests.at(-1).fields, ['qty']);
  assert.deepEqual(await dialog.getByRole('table', { name: '同步写入值' }).locator('td').allTextContents(), ['qty', '3', '8']);
  await click('调整选择');
  await pick();
  await click('忽略全部列');
  await dialog.getByText(/已忽略 2 列：qty、note/).waitFor();
  responses.push({ ...report, fields: [], ignored: report.fields,
    counts: { left: 1, right: 1, changed: 0, same: 1 }, sync: { production: false, disabled: '没有可更新的字段。' } },
    { ...difference, rows: [{ key: leftKey, left: leftKey, status: 'left', different: [] },
      { key: rightKey, right: rightKey, status: 'right', different: [] }], matched: 2, rowIds: [null, null] });
  await compareNow();
  await dialog.getByText('没有可更新的字段。').waitFor();
  assert.deepEqual(requests.findLast(req => req.action === 'compare').ignored, ['qty', 'note']);
  assert.equal(await button('预览同步').count(), 0);
  assert.ok(await fits());
  await match.selectOption('primary');
  assert.equal(requests.at(-1).action, 'release');
  assert.doesNotMatch(await dialog.innerText(), /已忽略 2 列/);
  assert.equal(await button('预览同步').count(), 0);
  await match.selectOption('unique:0');
  await run();
  assert.deepEqual(requests.findLast(req => req.action === 'compare').ignored, []);
  assert.ok(!await sync.isChecked());
  // The host serializes requests per window, including release of its encrypted result.
  releasing = defer();
  await match.selectOption('primary');
  assert.equal(requests.at(-1).action, 'release');
  await match.selectOption('unique:0');
  responses.push(report, difference);
  await compareNow();
  assert.equal(requests.at(-1).action, 'release');
  releasing.finish({ kind: 'released' });
  releasing = undefined;
  await sync.waitFor();
  await sync.check();
  responses.push({ kind: 'keys', stamp: '', options: [] });
  await click('刷新业务键');
  await dialog.getByText('两表没有可共同使用的业务唯一键。').waitFor();
  assert.ok(await button('开始全表对比').isDisabled());
  assert.equal(await sync.count(), 0);
  await match.selectOption('primary');
  responses.push({ kind: 'error', message: '无法读取两侧索引。' });
  await click('刷新业务键');
  await dialog.getByRole('alert').filter({ hasText: '无法读取两侧索引' }).waitFor();
  assert.ok(await button('开始全表对比').isEnabled());
  const late = defer();
  responses.push(late.promise);
  await click('加载业务键');
  await click('停止任务');
  late.finish(choices);
  await dialog.getByText('操作已取消。').waitFor();
  assert.equal(canceled.at(-1), requests.at(-1).requestId);
  assert.equal(await match.locator('option').count(), 1);
  const editMapping = () => click('字段映射');
  const target = name => field('右方列 ' + name);
  const col = (name, type = 'TEXT', primaryKey = false) => ({ name, type, primaryKey });
  const catalog = { kind: 'mapping', engine: 'postgresql', stamp: 'a'.repeat(64),
    left: [col('id', 'INT', true), col('sku'), col('shop'), col('qty',' INT '), col('note')],
    right: [col('region'), col('target_id','INT',true), col('balance','int'), col('memo'), col('product')] };
  const custom = { kind: 'pairs', key: 'unique', stamp: catalog.stamp, pairs: [
    { left: 'sku', right: 'product' }, { left: 'shop', right: 'region' },
    { left: 'qty', right: 'balance' }, { left: 'note', right: 'memo' },
  ] };
  const loading = defer();
  responses.push(loading.promise);
  await editMapping();
  await click('停止任务');
  loading.finish(catalog);
  await dialog.getByText('操作已取消。').waitFor();
  assert.equal(canceled.at(-1), requests.at(-1).requestId);
  assert.equal(await button('应用映射').count(), 0);
  for (const invalid of [{ ...catalog, stamp: '' }, { ...catalog, left: [col('sku'), col('sku')] },
    { ...catalog, engine: undefined }, { ...catalog, engine: 'sqlite' }, { ...catalog, engine: 'unknown' }]) {
    responses.push(invalid);
    await editMapping();
    await dialog.getByRole('alert').filter({ hasText: '字段映射信息无效' }).waitFor();
    assert.equal(await button('应用映射').count(), 0);
  }
  responses.push({ ...catalog, right: catalog.right.slice(1) });
  await editMapping();
  await field('映射匹配方式').selectOption('unique');
  assert.ok(await button('应用映射').isDisabled());
  assert.match(await dialog.innerText(), /列数不同/);
  await page.keyboard.press('Escape');
  await button('字段映射').waitFor();
  responses.push({ ...catalog, left: catalog.left.filter(c => !c.primaryKey) });
  await editMapping();
  await field('映射匹配方式').selectOption('unique');
  assert.ok(await button('应用映射').isDisabled());
  assert.match(await dialog.innerText(), /两表均需主键/);
  await click('取消映射');
  responses.push(catalog);
  await editMapping();
  const { requestId: mappingId, ...schemaRequest } = requests.at(-1);
  assert.ok(mappingId);
  assert.deepEqual(schemaRequest, { action: 'mapping', left: load.left, right: load.right });
  await field('映射匹配方式').selectOption('unique');
  assert.equal(await target('id').count(), 0);
  assert.equal(await target('qty').locator('option[value=target_id]').count(), 0);
  assert.equal(await target('qty').locator('option[value=region]').count(), 0);
  assert.equal(await target('qty').inputValue(), '');
  assert.ok(await button('应用映射').isDisabled());
  await target('note').selectOption('memo');
  assert.ok(await target('sku').locator('option[value=memo]').isDisabled());
  await target('qty').selectOption('balance');
  await target('sku').selectOption('product');
  assert.ok(await button('应用映射').isDisabled());
  await target('shop').selectOption('region');
  assert.ok(await fits());
  await click('应用映射');
  assert.ok(await button('开始全表对比').isDisabled());
  assert.equal(await match.locator('option[value=primary]').count(), 0);
  responses.push(choices);
  await click('加载业务键');
  assert.deepEqual(requests.at(-1).mapping, custom);
  assert.ok(await button('开始全表对比').isDisabled());
  await match.selectOption('unique:0');
  assert.match(await dialog.innerText(), /shop → region、sku → product/);
  responses.push({ kind: 'fields', fields: report.fields });
  await pick();
  assert.deepEqual(requests.at(-1).mapping, custom);
  assert.equal(await ignored('sku').count(), 0);
  assert.match(await ignored('note').locator('..').innerText(), /note → memo/);
  const mappedReport = { ...report, mapping: custom, token: 'mapped' };
  for (const mapping of [names, { ...custom, stamp: 'stale' }, { ...custom, pairs: custom.pairs.toReversed() }]) {
    responses.push({ ...mappedReport, mapping });
    await compareNow();
    await dialog.getByRole('alert').filter({ hasText: '对比报告与字段映射' }).waitFor();
    assert.equal(requests.at(-1).action, 'release');
  }
  responses.push(mappedReport, difference);
  await compareNow();
  await sync.check();
  const mappedRequest = requests.findLast(req => req.action === 'compare');
  assert.deepEqual(mappedRequest.mapping, custom);
  assert.deepEqual(mappedRequest.match, unique);
  assert.match(await field('更新字段 qty').locator('..').innerText(), /qty → balance/);
  assert.match(await dialog.getByRole('table').innerText(), /qty → balance/);
  assert.match(await dialog.innerText(), /导出.*左方列名/);
  await field('更新字段 note').uncheck();
  assert.ok(await fits());
  responses.push(plan);
  await click('预览同步');
  await confirmation.waitFor();
  assert.deepEqual(requests.at(-1).fields, ['qty']);
  assert.match(await dialog.innerText(), /shop → region、sku → product/);
  assert.deepEqual(await dialog.getByRole('table', { name: '同步写入值' }).locator('td').allTextContents(),
    ['qty → balance', '3', '8']);
  await click('调整选择');
  responses.push(catalog);
  await editMapping();
  assert.equal(await target('sku').inputValue(), 'product');
  await target('shop').selectOption('');
  await click('取消映射');
  assert.ok(await sync.isChecked());
  responses.push({ ...catalog, stamp: 'e'.repeat(64) });
  await editMapping();
  await dialog.getByText(/表结构已变化/).waitFor();
  assert.equal(await target('sku').inputValue(), '');
  await click('取消映射');
  await click('恢复同名匹配');
  assert.equal(requests.at(-1).action, 'release');
  assert.equal(await match.inputValue(), 'primary');
  assert.equal(await sync.count(), 0);
  // Explicit partial mapping. Real names may look like a sentinel, and the two sides may have different lengths.
  const audit = 'audit_' + 'old'.repeat(45);
  const partialCatalog = { ...catalog, left: [...catalog.left, col('legacy', 'BYTEA'), col('old')],
    right: [...catalog.right, col(audit), col('skip'), col('private')] };
  const partial = { ...custom, kind: 'partial', omitted: { left: ['legacy', 'old'], right: [audit, 'skip', 'private'] } };
  const confirmOmitted = field('确认未映射列');
  const partialMode = field('映射匹配方式');
  const fullyPaired = [col('id', 'INT', true), col('sku'), col('qty', 'INT')];
  responses.push({ ...catalog, left: fullyPaired, right: fullyPaired });
  await editMapping();
  await partialMode.selectOption('partial');
  assert.ok(await confirmOmitted.isDisabled());
  assert.match(await dialog.innerText(), /没有未映射列/);
  await target('qty').selectOption({ label: '跳过' });
  assert.ok(await confirmOmitted.isDisabled());
  assert.match(await dialog.innerText(), /至少要映射完整业务键/);
  await click('取消映射');
  responses.push(partialCatalog);
  await editMapping();
  await partialMode.waitFor();
  assert.equal(await partialMode.locator('option[value=partial]').count(), 1);
  await partialMode.selectOption('partial');
  assert.equal(await target('id').count(), 0);
  assert.equal(await target('qty').locator('option[value=target_id]').count(), 0);
  await target('legacy').selectOption({ label: '跳过' });
  await target('old').selectOption('skip');
  assert.ok(await target('sku').locator('option[value=skip]').isDisabled());
  await target('sku').selectOption('product');
  await target('shop').selectOption('region');
  await target('qty').selectOption('balance');
  assert.ok(await button('应用映射').isDisabled());
  await target('note').selectOption('memo');
  await confirmOmitted.check();
  assert.ok(await button('应用映射').isEnabled());
  await target('old').selectOption({ label: '跳过' });
  assert.ok(!await confirmOmitted.isChecked());
  assert.ok(await button('应用映射').isDisabled());
  const omittedVisible = async () => {
    const text = await dialog.innerText();
    assert.ok(text.includes('左方未映射 legacy、old'));
    assert.ok(text.includes('右方未映射 ' + audit + '、skip、private'));
    assert.ok(await fits());
  };
  await omittedVisible();
  await confirmOmitted.focus();
  await page.keyboard.press('Space');
  await click('应用映射');
  assert.ok(await button('开始全表对比').isDisabled());
  assert.equal(await match.locator('option[value=primary]').count(), 0);
  await omittedVisible();
  for (const fields of [['shop', 'legacy'], ['shop', 'sku', 'qty', 'note']]) {
    responses.push({ ...choices, options: [{ ...option, fields }] });
    await click('加载业务键');
    await dialog.getByRole('alert').filter({ hasText: '业务键列表无效' }).waitFor();
    assert.ok(await button('开始全表对比').isDisabled());
  }
  responses.push(choices);
  await click('加载业务键');
  assert.deepEqual(requests.at(-1).mapping, partial);
  await match.selectOption('unique:0');
  responses.push(partialCatalog);
  await editMapping();
  assert.equal(await partialMode.inputValue(), 'partial');
  assert.equal(await target('old').locator('option:checked').innerText(), '跳过');
  assert.ok(!await confirmOmitted.isChecked());
  await click('取消映射');
  await page.evaluate(() => { document.documentElement.dataset.cbTheme = 'light'; });
  responses.push({ kind: 'fields', fields: ['qty', 'note', 'legacy'] });
  await pick();
  await dialog.getByRole('alert').filter({ hasText: '忽略列列表无效' }).waitFor();
  responses.push({ kind: 'fields', fields: ['qty', 'note'] });
  await pick();
  assert.deepEqual(requests.at(-1).mapping, partial);
  assert.equal(await ignored('legacy').count(), 0);
  assert.equal(await button('忽略全部列').count(), 0);
  await ignored('note').check();
  assert.ok(await ignored('qty').isDisabled());
  await ignored('note').uncheck();
  assert.ok(await ignored('qty').isEnabled());
  await ignored('note').check();
  const partialReport = { ...ignoreNote, mapping: partial, token: 'partial-report' };
  for (const mapping of [custom, { ...partial, omitted: undefined },
    { ...partial, omitted: { ...partial.omitted, right: ['private', 'skip', audit] } },
    { ...partial, omitted: { ...partial.omitted, left: ['legacy'] } }]) {
    responses.push({ ...partialReport, mapping });
    await compareNow();
    await dialog.getByRole('alert').filter({ hasText: '对比报告与字段映射' }).waitFor();
    assert.equal(requests.at(-1).action, 'release');
    assert.equal(requests.at(-1).token, 'partial-report');
  }
  const projected = { ...difference, rows: [
    { status: 'left', key: leftKey, left: { ...leftKey, qty: 4 }, different: [] },
    { status: 'right', key: rightKey, right: { ...rightKey, qty: 7 }, different: [] },
    { status: 'changed', key, left: { ...key, qty: 8 }, right: { ...key, qty: 3 }, different: ['qty'] },
  ] };
  const leaked = structuredClone(projected);
  leaked.rows[0].left.legacy = 'never-show';
  responses.push(partialReport, leaked);
  await compareNow();
  await dialog.getByRole('alert').filter({ hasText: '差异页' }).waitFor();
  assert.doesNotMatch(await dialog.innerText(), /never-show/);
  responses.push(partialReport, projected);
  await compareNow();
  await sync.waitFor();
  const partialRequest = requests.findLast(req => req.action === 'compare');
  assert.deepEqual(partialRequest.mapping, partial);
  assert.deepEqual(partialRequest.ignored, ['note']);
  assert.deepEqual(partialRequest.match, unique);
  assert.equal(await dialog.getByRole('table').getByRole('checkbox').count(), 1);
  assert.match(await dialog.getByRole('table').innerText(), /qty → balance = 4/);
  await sync.check();
  assert.ok(await field('更新字段 qty').isChecked());
  for (const f of ['legacy', 'old', 'note', 'shop', 'sku', 'id', 'private'])
    assert.equal(await field('更新字段 ' + f).count(), 0);
  await omittedVisible();
  responses.push({ ...plan, rows: [{ ...plan.rows[0], fields: ['legacy'] }] });
  await click('预览同步');
  await dialog.getByRole('alert').filter({ hasText: '同步预览' }).waitFor();
  responses.push(plan);
  await click('预览同步');
  await confirmation.waitFor();
  assert.deepEqual(requests.at(-1).fields, ['qty']);
  await omittedVisible();
  assert.match(await dialog.innerText(), /已忽略 1 列：note → memo/);
  assert.equal(await dialog.getByRole('columnheader', { name: '左方列 → 右方写入列' }).count(), 1);
  assert.deepEqual(await dialog.getByRole('table', { name: '同步写入值' }).locator('td').allTextContents(),
    ['qty → balance', '3', '8']);
  await confirmation.check();
  responses.push({ kind: 'synced', insert: 0, update: 1 });
  await click('确认同步 1 行');
  await dialog.getByText(/已同步 1 行 · 新增 0 · 更新 1/).waitFor();
  assert.equal(requests.at(-1).action, 'release');
  assert.ok(await button('开始全表对比').isDisabled());
  assert.match(await dialog.innerText(), /重新核对.*映射/);
  responses.push({ ...partialCatalog, stamp: 'c'.repeat(64) });
  await editMapping();
  await dialog.getByText(/表结构已变化/).waitFor();
  assert.equal(await target('sku').inputValue(), '');
  assert.ok(await button('应用映射').isDisabled());
  await click('取消映射');
  assert.ok(await button('开始全表对比').isDisabled());
  // A right-only extra column still requires review. The next request must use the freshly fetched stamp.
  const refreshed = { ...catalog, stamp: 'f'.repeat(64), left: fullyPaired, right: [...fullyPaired, col('audit')] };
  responses.push(refreshed);
  await editMapping();
  assert.equal(await partialMode.inputValue(), 'partial');
  assert.match(await dialog.innerText(), /右方未映射 audit/);
  await confirmOmitted.check();
  await click('应用映射');
  responses.push({ ...choices, options: [{ ...option, fields: ['sku'] }] });
  await click('加载业务键');
  assert.deepEqual(requests.at(-1).mapping, { kind: 'partial', key: 'unique', stamp: refreshed.stamp,
    pairs: [{ left: 'sku', right: 'sku' }, { left: 'qty', right: 'qty' }], omitted: { left: [], right: ['audit'] } });
  await match.selectOption('unique:0');
  assert.ok(await button('开始全表对比').isEnabled());
  await click('恢复同名匹配');

  // Opt-in is independent of partial mapping approval. Changing a column, mode
  // or live catalog must never carry over either confirmation.
  const convertedCatalog = { ...refreshed, stamp: 'k'.repeat(64),
    right: [col('id','BIGINT',true), col('sku'), col('qty','BIGINT'), col('audit')] };
  const enable = field('允许类型转换'), verify = field('已核对类型变化');
  const accept = button('应用映射');
  responses.push(convertedCatalog);
  await editMapping();
  assert.ok(!await enable.isChecked());
  assert.equal(await target('qty').count(), 0);
  assert.equal(await target('id').count(), 0);
  await enable.focus();
  await page.keyboard.press('Space');
  assert.equal(await target('id').inputValue(), '');
  assert.match(await target('id').locator('option[value=id]').innerText(), /BIGINT.*转换/);
  assert.equal(await target('id').locator('option[value=qty]').count(), 0);
  assert.equal(await target('qty').inputValue(), '');
  assert.equal(await target('qty').locator('option[value=id]').count(), 0);
  assert.match(await target('qty').locator('option[value=qty]').innerText(), /BIGINT.*转换/);
  await target('qty').selectOption('qty');
  assert.ok(await verify.isDisabled());
  await partialMode.selectOption('partial');
  assert.ok(!await enable.isChecked());
  assert.equal(await verify.count(), 0);
  assert.equal(await target('qty').inputValue(), '');
  await enable.check();
  await target('qty').selectOption('qty');
  await confirmOmitted.check();
  assert.ok(await accept.isDisabled());
  await verify.check();
  assert.ok(await accept.isEnabled());
  await target('qty').selectOption('audit');
  assert.ok(!await verify.isChecked() && !await confirmOmitted.isChecked());
  await verify.check();
  assert.ok(await accept.isDisabled());
  await enable.uncheck();
  assert.equal(await target('qty').inputValue(), '');
  assert.equal(await verify.count(), 0);
  assert.ok(await accept.isDisabled());
  await enable.check();
  await target('qty').selectOption('qty');
  await verify.check();
  await confirmOmitted.check();
  assert.ok(await fits());
  await accept.click();
  const conversion = { engine: 'postgresql', kind: 'integer', from: 'INT', to: 'BIGINT' };
  const convertedMapping = { kind: 'partial', key: 'unique', stamp: convertedCatalog.stamp,
    pairs: [{ left: 'sku', right: 'sku' }, { left: 'qty', right: 'qty', conversion }],
    omitted: { left: [], right: ['audit'] } };
  assert.match(await dialog.innerText(), /qty → qty（INT → BIGINT）/);
  responses.push({ ...choices, options: [{ ...option, fields: ['audit'] }] });
  await click('加载业务键');
  await dialog.getByRole('alert').filter({ hasText: '业务键列表无效' }).waitFor();
  assert.deepEqual(requests.at(-1).mapping, convertedMapping);
  assert.ok(await button('开始全表对比').isDisabled());
  const validKey = { ...option, fields: ['sku'] };
  responses.push({ ...choices, options: [validKey, { ...option, fields: ['qty'] }] });
  await click('加载业务键');
  await match.selectOption('unique:1');
  assert.ok(await button('开始全表对比').isEnabled());
  assert.match(await dialog.innerText(), /业务键 qty → qty（INT → BIGINT）/);
  await match.selectOption('unique:0');
  const convertedReport = { ...report, token: 'converted', mapping: convertedMapping, keys: ['sku'],
    fields: ['qty'], match: { ...unique, ...validKey }, counts: { left: 0, right: 0, changed: 1, same: 1 } };
  for (const bad of [undefined, { ...conversion, to: 'text' }, { ...conversion, kind: 'integerToText' },
    { ...conversion, extra: true }]) {
    responses.push({ ...convertedReport, mapping: { ...convertedMapping, pairs: [
      convertedMapping.pairs[0], { left: 'qty', right: 'qty', conversion: bad },
    ] } });
    await compareNow();
    await dialog.getByRole('alert').filter({ hasText: '对比报告与字段映射' }).waitFor();
    assert.equal(requests.at(-1).action, 'release');
    assert.equal(requests.at(-1).token, 'converted');
  }
  const convertedPage = qty => ({ kind: 'page', page: 1, matched: 1, rowIds: ['c1'], rows: [
    { key: { sku:'001' }, status:'changed', different:['qty'], left:{sku:'001',qty:18}, right:{sku:'001',qty} },
  ] });
  // A BIGINT string can be equal to the source INT, or invalid even before a preview.
  for (const qty of ['18', '018']) {
    responses.push(convertedReport, convertedPage(qty));
    await compareNow();
    await dialog.getByRole('alert').filter({ hasText: '差异页缺少行标识或记录不一致' }).waitFor();
    assert.equal(requests.at(-1).action, 'release');
    assert.equal(await field('同步 {"sku":"001"}').count(), 0);
  }
  responses.push(convertedReport, convertedPage('10'));
  await compareNow();
  await field('同步 {"sku":"001"}').check();
  assert.match(await dialog.getByRole('table').innerText(), /qty → qty（INT → BIGINT） = "10"/);
  const update = { ...plan, rows: [{id:'c1',action:'update',fields:['qty'],converted:{qty:18}}] };
  for (const converted of [undefined, {}, {qty:'18'}, {qty:18,sku:'001'}]) {
    responses.push({ ...update, rows:[{...update.rows[0],converted}] });
    await click('预览同步');
    await dialog.getByRole('alert').filter({ hasText: '同步预览' }).waitFor();
    assert.equal(await button('确认同步 1 行').count(), 0);
  }
  responses.push(update);
  await click('预览同步');
  await confirmation.waitFor();
  assert.deepEqual(await dialog.getByRole('table',{name:'同步写入值'}).locator('td').allTextContents(),
    ['qty → qty（INT → BIGINT）','"10"','18','18']);
  assert.ok(await fits());
  await click('调整选择');
  responses.push(convertedCatalog);
  await editMapping();
  assert.ok(await enable.isChecked());
  assert.equal(await target('qty').inputValue(),'qty');
  assert.ok(!await verify.isChecked() && !await confirmOmitted.isChecked());
  await click('取消映射');
  responses.push({ ...convertedCatalog, stamp: 'another' });
  await editMapping();
  assert.ok(!await enable.isChecked());
  assert.equal(await target('qty').inputValue(), '');
  await click('取消映射');
  await click('恢复同名匹配');
  responses.push(choices);
  await click('加载业务键');
  assert.deepEqual(requests.at(-1).mapping, names);
  await match.selectOption('unique:0');
  const outdated = defer();
  responses.push(outdated.promise);
  await compareNow();
  await button('停止任务').waitFor();
  await page.evaluate(() => window.reconnect());
  outdated.finish({ ...report, token: 'stale' });
  await dialog.getByText(/连接或表已变化/).waitFor();
  await button('停止任务').waitFor({ state: 'hidden' });
  assert.equal(requests.at(-1).action, 'release');
  assert.equal(requests.at(-1).token, 'stale');
  assert.equal(await match.count(), 0);
  assert.equal(await sync.count(), 0);
  assert.equal(responses.length, 0);
  assert.deepEqual(errors, []);
  console.log('PASS — full and partial business-key mapping, omissions, opt-in conversions, update review and stale responses');
} finally { await browser.close(); }

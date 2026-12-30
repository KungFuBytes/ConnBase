// node tests/verifyCsvStream.mjs — offline Chromium, only the Electron I/O bridge is simulated.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { build } from 'vite';

const entry = resolve('tests/csvStreamHarness.tsx');
const { output } = await build({
  logLevel: 'error', build: { write: false, rollupOptions: { input: entry } },
  plugins: [{
    name: 'csv-stream-harness',
    resolveId: id => id === entry ? id : undefined,
    load: id => id !== entry ? undefined : `
      import { useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import '../src/renderer/index.css';
      import { ImportModal } from '../plugins/workbenches/data/src/renderer/components/modals/ImportModal';
      import { useAppStore } from '../src/renderer/store/useAppStore';

      const initial = { connectionId: 'test', dbType: 'sqlite', database: 'main', tableOrCollection: 'codes' };
      function connect({ dbType, readOnly }) {
        useAppStore.setState({
          connections: [{ id: 'test', type: dbType, updatedAt: 'v1', readOnly }],
          statuses: { test: { connectionId: 'test', status: 'connected' } },
        });
      }
      connect(initial);
      function App() {
        const [target, setTarget] = useState(initial);
        const [open, setOpen] = useState(true);
        window.reconnect = () => connect(target);
        window.dismiss = () => setOpen(false);
        window.show = overrides => {
          const next = { ...initial, ...overrides };
          connect(next);
          setTarget(next);
          setOpen(true);
        };
        return <ImportModal {...target} open={open} onImported={() => window.imported++} onClose={() => setOpen(false)} />;
      }
      createRoot(document.getElementById('root')).render(<App />);
    `,
  }],
});
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ offline: true, viewport: { width: 920, height: 650 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.route('http://localhost/', route => route.fulfill({
    contentType: 'text/html', body: '<!doctype html><html lang="zh-CN"><body><div id="root"></div></body></html>',
  }));
  await page.goto('http://localhost/');
  await page.evaluate(() => {
    window.imported = 0;
    window.requests = [];
    window.pending = new Map();
    window.nexusApi = { io: {
      onProgress: listener => {
        window.progress = listener;
        return () => { delete window.progress; };
      },
      cancelJob: async requestId => window.stopped = requestId,
      importCsvStream: request => {
        window.requests.push(request);
        if (['discard', 'discard-review'].includes(request.action)) return Promise.resolve({ success: true });
        return new Promise((resolve,reject) => window.pending.set(request.requestId,
          result => result === 'transport-error' ? reject(new Error('unavailable')) : resolve(result)));
      },
    } };
  });
  await page.addStyleTag({ content: output.find(item => item.fileName.endsWith('.css')).source });
  await page.addScriptTag({ type: 'module', content: output.find(item => item.isEntry).code });
  const dialog = page.getByRole('dialog');
  const button = name => page.getByRole('button', { name, exact: true });
  const click = name => button(name).click();
  const mode = page.getByLabel('导入方式');
  const format = page.getByLabel('源文件格式');
  const stream = '大文件严格追加';
  const show = async options => {
    await click('取消');
    await dialog.waitFor({ state: 'hidden' });
    await page.evaluate(opts => window.show(opts), options);
    await dialog.waitFor();
  };
  await dialog.waitFor();
  for (const dbType of ['sqlite', 'mysql', 'postgresql']) {
    if (dbType !== 'sqlite') await show({ dbType });
    assert.equal(await mode.inputValue(), 'append');
    assert.equal(await mode.locator('option', { hasText: stream }).count(), 1);
    await mode.selectOption({ label: stream });
    assert.match(await dialog.innerText(), /UTF-8/);
    assert.match(await dialog.innerText(), /1 GiB/);
    await format.selectOption('json');
    assert.equal(await mode.inputValue(), 'append');
    assert.equal(await mode.locator('option', { hasText: stream }).count(), 0);
  }
  for (const options of [{ readOnly: true }, { dbType: 'mssql' }]) {
    await show(options);
    assert.equal(await mode.locator('option', { hasText: stream }).count(), 0);
  }
  const target = { connectionId: 'test', dbType: 'sqlite', database: 'main', schema: undefined, tableOrCollection: 'codes', format: 'csv' };
  const columns = [
    { name: 'code', type: 'TEXT', primaryKey: true, nullable: false, defaultValue: null },
    { name: 'batch', type: 'TEXT', primaryKey: true, nullable: false, defaultValue: null },
    { name: 'qty', type: 'INTEGER', primaryKey: false, nullable: true, defaultValue: null },
  ];
  const mapping = [
    { source: '编号', target: 'code', conversion: 'preserve' },
    { source: 'batch', target: 'batch', conversion: 'preserve' },
    { source: 'qty', target: 'qty', conversion: 'preserve' },
  ];
  const preview = token => ({
    success: true, filePath: '批次.csv',
    preview: { token, total: 34817, columns, mapping, sample: [
      { position: 2, values: { 编号: '001', batch: 'X', qty: '17' } },
      { position: 3, values: { 编号: '002', batch: 'Y', qty: '08' } },
    ] },
  });
  const request = async action => {
    await page.waitForFunction(() => window.requests.length);
    const { requestId, ...payload } = await page.evaluate(() => window.requests.shift());
    assert.equal(payload.action, action);
    assert.match(requestId, /^[a-f0-9-]{36}$/);
    return { requestId, payload };
  };
  const finish = (requestId, result) => page.evaluate(([id, response]) => {
    window.pending.get(id)(response);
    window.pending.delete(id);
  }, [requestId, result]);
  const choose = async () => {
    await click('选择文件并预览');
    const { requestId, payload } = await request('preview');
    assert.deepEqual(payload, { ...target, action: 'preview' });
    return requestId;
  };
  const confirm = '确认校验并追加';
  await show({});
  await mode.selectOption({ label: stream });
  const progress = (requestId, phase, rows, total) => page.evaluate(
    event => window.progress(event), { requestId, phase, rows, total },
  );
  const status = page.getByRole('status', { name: '导入进度' });
  const first = await choose();
  await progress(first, 'preview', 817);
  await status.filter({ hasText: /扫描.*817/ }).waitFor();
  assert.doesNotMatch(await status.innerText(), /\/|%/);
  await finish(first, preview('grant'));
  await button(confirm).waitFor();
  assert.match(await dialog.innerText(), /批次\.csv/);
  assert.match(await dialog.innerText(), /全量校验/);
  assert.match(await dialog.innerText(), /事务/);
  assert.match(await dialog.innerText(), /回滚/);
  assert.match(await dialog.innerText(), /34,?817 条记录/);
  const conversion = page.getByLabel('qty 的转换方式');
  assert.equal(await conversion.locator('option[value="empty-default"]').count(), 0);
  await page.getByLabel('编号 的目标字段').selectOption('skip');
  assert.ok(await button(confirm).isDisabled());
  await page.getByRole('alert').filter({ hasText: '主键' }).waitFor();
  await page.getByLabel('编号 的目标字段').selectOption({ label: 'code TEXT · 主键' });
  await conversion.selectOption('integer');
  await page.getByLabel('切换预览记录').selectOption('1');
  await page.getByRole('cell', { name: '8', exact: true }).waitFor();
  await click(confirm);
  const applied = await request('apply');
  assert.deepEqual(applied.payload, {
    ...target, action: 'apply', token: 'grant', mapping: [mapping[0], mapping[1], { ...mapping[2], conversion: 'integer' }],
  });
  await progress(applied.requestId, 'preview', 923, 34817);
  await status.filter({ hasText: /全量校验.*923.*34,?817/ }).waitFor();
  await progress(first, 'commit', 0);
  assert.ok(await button('停止导入').isEnabled());
  await progress(applied.requestId, 'write', 106, 34817);
  await status.filter({ hasText: /写入.*106.*34,?817/ }).waitFor();
  await progress(applied.requestId, 'commit', 34817, 34817);
  await status.filter({ hasText: '正在提交' }).waitFor();
  assert.ok(await button('停止导入').isDisabled());
  await page.keyboard.press('Escape');
  assert.ok(await dialog.isVisible());
  await finish(applied.requestId, { success: true, importedCount: 34817 });
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => window.imported), 1);
  await page.evaluate(() => { document.documentElement.dataset.cbTheme = 'dark'; window.show({}); });
  await page.setViewportSize({ width: 390, height: 445 });
  await mode.selectOption({ label: stream });
  await finish(await choose(), preview('retry'));
  await click(confirm);
  const firstTry = await request('apply');
  await finish(firstTry.requestId, { success: false, canRemap: true, error: '第 700 行转换失败。' });
  const alert = page.getByRole('alert');
  await alert.filter({ hasText: '第 700 行' }).waitFor();
  assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth));
  await conversion.selectOption('text');
  await click(confirm);
  const retry = await request('apply');
  assert.equal(retry.payload.token, 'retry');
  assert.equal(retry.payload.mapping[2].conversion, 'text');
  await progress(retry.requestId, 'write', 832, 34817);
  await click('停止导入');
  assert.equal(await page.evaluate(() => window.stopped), retry.requestId);
  assert.ok(await button('停止导入').isDisabled());
  await finish(retry.requestId, { success: false, canceled: true });
  await button('选择文件并预览').waitFor();
  assert.doesNotMatch(await dialog.innerText(), /批次\.csv/);
  await finish(await choose(), preview('unknown'));
  await click(confirm);
  const unknown = await request('apply');
  await progress(unknown.requestId, 'commit', 34817, 34817);
  await finish(unknown.requestId, { success: false, error: '提交结果未知，请先核对目标表，不要重复提交。' });
  await alert.filter({ hasText: '不要重复提交' }).waitFor();
  assert.equal(await button(confirm).count(), 0);
  assert.equal(await page.evaluate(() => window.imported), 1);
  const discard = async token => {
    const result = await request('discard');
    assert.deepEqual(result.payload, { ...target, token, action: 'discard' });
  };
  await finish(await choose(), { success: false, error: 'CSV 第 700 行不是有效的 UTF-8 文本。' });
  await alert.filter({ hasText: '第 700 行' }).waitFor();
  const blank = preview('blank');
  blank.preview.sample[1].values.batch = ' ';
  await finish(await choose(), blank);
  await alert.filter({ hasText: '第 3 行主键不能为空' }).waitFor();
  assert.ok(await button(confirm).isDisabled());
  await click('重新选择');
  await discard('blank');
  await finish(await choose(), preview('abandoned'));
  await click(confirm);
  const abandoned = await request('apply');
  await finish(abandoned.requestId, { success: false, canRemap: true, error: '请修改映射。' });
  await alert.filter({ hasText: '请修改映射' }).waitFor();
  await page.keyboard.press('Escape');
  await discard('abandoned');
  await dialog.waitFor({ state: 'hidden' });
  await page.evaluate(() => window.show({}));
  await mode.selectOption({ label: stream });
  await finish(await choose(), preview('close'));
  await click('关闭');
  await discard('close');
  await page.evaluate(() => window.show({}));
  await mode.selectOption({ label: stream });
  await finish(await choose(), preview('unmount'));
  await button(confirm).waitFor();
  await page.evaluate(() => window.dismiss());
  await discard('unmount');
  const start = async () => {
    await page.evaluate(() => window.show({}));
    await mode.selectOption({ label: stream });
    return choose();
  };
  const canceled = await start();
  await click('停止导入');
  await finish(canceled, preview('too-late'));
  await discard('too-late');
  await button('选择文件并预览').waitFor();
  const oldTarget = await choose();
  await page.evaluate(() => window.show({ tableOrCollection: 'other' }));
  await page.getByRole('heading', { name: '导入数据 · other' }).waitFor();
  await finish(oldTarget, preview('old-target'));
  await discard('old-target');
  assert.equal(await page.evaluate(() => window.stopped), oldTarget);
  assert.equal(await button(confirm).count(), 0);
  await click('取消');
  await finish(await start(), preview('reconnect'));
  await button(confirm).waitFor();
  await page.evaluate(() => window.reconnect());
  await discard('reconnect');
  assert.equal(await button(confirm).count(), 0);
  await page.evaluate(() => window.dismiss());
  await finish(await start(), preview('in-flight'));
  await click(confirm);
  const stale = await request('apply');
  await page.evaluate(() => window.dismiss());
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => window.stopped), stale.requestId);
  await finish(stale.requestId, { success: false, canRemap: true, error: '过期结果' });
  await discard('in-flight');
  await finish(await start(), preview('committing'));
  await click(confirm);
  const committing = await request('apply');
  await progress(committing.requestId, 'commit', 34817, 34817);
  await status.filter({ hasText: '正在提交' }).waitFor();
  await page.evaluate(() => window.dismiss());
  await dialog.waitFor({ state: 'hidden' });
  await finish(committing.requestId, { success: true, importedCount: 34817 });
  assert.equal(await page.evaluate(() => window.stopped), stale.requestId);
  assert.equal(await page.evaluate(() => window.imported), 1);
  assert.deepEqual(await page.evaluate(() => window.requests), []);
  assert.equal(await page.evaluate(() => typeof window.progress), 'undefined');
  const reviewMode = '大文件核对已有记录';
  const reviewPreview = token => {
    const data = preview(token);
    data.preview.columns = [...columns, { name: 'sku', type: 'TEXT', primaryKey: false, nullable: false },
      { name: 'note', type: 'TEXT', primaryKey: false, nullable: true }];
    data.preview.mapping = [...mapping, { source: 'sku', target: 'sku', conversion: 'preserve' },
      { source: 'note', target: 'note', conversion: 'preserve' }];
    for (const row of data.preview.sample) Object.assign(row.values, { sku: '000' + row.position, note: '保留' });
    data.preview.uniqueKeys = [{ index: 'ux_shop', fields: ['batch','sku'] }];
    return data;
  };
  const primary = { kind: 'primary' };
  const unique = { kind: 'unique', index: 'ux_shop' };
  const reviewPage = (token, match, page = 1, filter = 'all', writeRestriction) => {
    const counts = { changed: 502, unchanged: 34311, unmatched: 1, duplicate: 2, missing: 1, conflict: 0, invalid: 0 };
    const rows = Array.from({ length: Math.min(50, (filter === 'all' ? 34817 : counts[filter]) - (page-1)*50) }, (_,i) => {
      const position = filter === 'duplicate' ? [504,34818][i] : (page - 1)*50 + i + 2;
      const matchValues = match.kind === 'unique' ? { batch: 'X', sku: '000' + position } : { code: '000' + position, batch: 'X' };
      if (filter === 'duplicate') return { position, status: 'duplicate', matchValues: { ...matchValues, sku:'dup' }, cells: [] };
      return { position, status: 'changed', matchValues, cells: [
        { field: 'qty', original: 3, proposed: String(position) },
        { field: 'note', original: null, proposed: '未选备注' + position },
      ] };
    });
    return { success: true, csvReview: { token, match, page, pageSize: 50, filter, counts, total: 34817, rows, writeRestriction } };
  };
  const beginReview = async (options = {}) => {
    await page.evaluate(opts => window.show(opts), options);
    await mode.waitFor();
    assert.equal(await mode.locator('option[value=stream-review]').count(), 1);
    await mode.selectOption({ label: reviewMode });
    assert.match(await dialog.innerText(), /100,?000|10 万/);
  };
  const openFile = async token => {
    await click('选择文件并预览');
    const { requestId, payload } = await request('review-preview');
    assert.deepEqual(payload, { ...target, action: 'review-preview' });
    await finish(requestId, reviewPreview(token));
    await button('核对差异').waitFor();
  };
  const matchField = page.getByLabel('匹配键', { exact: true });
  const filterField = page.getByLabel('核对状态', { exact: true });
  const fits = () => dialog.evaluate(el => [el,el.querySelector('.cbui-dialog-body')].every(n=>n.scrollWidth<=n.clientWidth));
  await beginReview();
  await openFile('large-file');
  assert.equal(await matchField.inputValue(), 'primary');
  assert.ok(await page.getByLabel('编号 的转换方式').locator('option[value=integer]').isDisabled());
  await matchField.selectOption('unique:ux_shop');
  assert.ok(await button('核对差异').isDisabled());
  assert.match(await dialog.innerText(), /明确跳过/);
  await page.getByLabel('编号 的目标字段').selectOption('skip');
  await click('核对差异');
  const initialCheck = await request('compare');
  const mapped = structuredClone(reviewPreview('large-file').preview.mapping);
  mapped[0].target = null;
  assert.deepEqual(initialCheck.payload, { ...target, action:'compare', match:unique, mapping:mapped, token:'large-file' });
  await finish(initialCheck.requestId, { success:false, canRemap:true, error:'请调整字段映射。' });
  await alert.filter({ hasText: '请调整字段映射。' }).waitFor();
  await click('核对差异');
  const check = await request('compare');
  assert.deepEqual(check.payload, initialCheck.payload);
  await progress(check.requestId,'preview',128,34817);
  await status.filter({ hasText: /核对.*128/ }).waitFor();
  await finish(check.requestId,reviewPage('large-review',unique));
  await filterField.waitFor();
  assert.match(await dialog.innerText(), /重复匹配键 2/);
  assert.ok(await fits());
  const rowField = (line,column) => page.getByLabel('第 ' + line + ' 行 ' + column,{exact:true});
  const readPage = async (n, filter, token='large-review', match=unique, restriction) => {
    const req = await request('page');
    assert.deepEqual(req.payload, { ...target, action:'page', token, page:n, filter });
    await finish(req.requestId, reviewPage(token,match,n,filter,restriction));
  };
  assert.equal(await rowField(2,'qty').count(), 1);
  await rowField(2,'qty').focus();
  await page.keyboard.press('Space');
  await click('下一页');
  await readPage(2,'all');
  await rowField(52,'note').check();
  const exportReview = button('导出筛选结果');
  assert.equal(await exportReview.count(),1);
  assert.match(await dialog.innerText(), /Excel.*全部页.*明文.*勾选.*已更新/);
  assert.match(await dialog.innerText(), /无变化 34,311/);
  assert.match(await dialog.innerText(), /当前筛选 34,817 条/);
  assert.match(await dialog.innerText(), /2 个单元格/);
  const selection = [{position:2,fields:['qty']},{position:52,fields:['note']}];
  const startExport = async (token, filter, selected) => {
    await exportReview.focus();
    await page.keyboard.press('Enter');
    const task = await request('export-review');
    assert.deepEqual(task.payload,{...target,action:'export-review',token,filter,selection:selected});
    return task.requestId;
  };
  const exporting = await startExport('large-review','all',selection);
  assert.ok(await filterField.isDisabled());
  assert.ok(await rowField(52,'note').isDisabled());
  await progress(exporting,'export',1045,34817);
  await page.getByRole('status',{name:'导出进度'}).filter({hasText:/导出.*1,045.*34,817/}).waitFor();
  await click('停止导出');
  assert.equal(await page.evaluate(()=>window.stopped),exporting);
  await finish(exporting,{success:false,canceled:true});
  await dialog.getByText('已取消导出。',{exact:true}).waitFor();
  assert.ok(await rowField(52,'note').isChecked());
  for(const [response,notice] of [
    [{success:false,error:'Excel 超过上限，请缩小筛选范围。'},'Excel 超过上限'],
    ['transport-error','无法确认导出结果'],
    [{success:true,exportedCount:50},'导出记录数'],
  ]) {
    await finish(await startExport('large-review','all',selection),response);
    await alert.filter({hasText:notice}).waitFor();
    assert.ok(await rowField(52,'note').isChecked());
    assert.ok(await fits());
  }
  await filterField.selectOption('duplicate');
  await readPage(1,'duplicate');
  await dialog.getByRole('cell',{name:'34818',exact:true}).waitFor();
  assert.equal(await dialog.getByRole('checkbox').count(),0);
  assert.match(await dialog.innerText(), /当前页外 2/);
  assert.ok(await dialog.getByRole('cell',{name:'重复匹配键',exact:true}).first().evaluate(el=>{
    const range = document.createRange();
    range.selectNodeContents(el);
    return range.getClientRects().length === 1 && el.scrollWidth <= el.clientWidth;
  }));
  await finish(await startExport('large-review','duplicate',selection),{success:true,exportedCount:2});
  await dialog.getByText('已导出 2 条记录。',{exact:true}).waitFor();
  assert.equal(await filterField.inputValue(),'duplicate');
  await filterField.selectOption('conflict');
  await readPage(1,'conflict');
  await dialog.getByText('当前筛选没有记录。').waitFor();
  assert.ok(await exportReview.isDisabled());
  await filterField.selectOption('all');
  await readPage(1,'all');
  await rowField(2,'qty').waitFor();
  assert.ok(await rowField(2,'qty').isChecked());
  assert.ok(!await rowField(2,'note').isChecked());
  await click('复核已选');
  const confirmUpdate = page.getByLabel('已核对目标与全部更新值',{exact:true});
  const applyTwo = button('确认更新 2 条');
  assert.equal(await exportReview.count(),0);
  assert.ok(await applyTwo.isDisabled());
  assert.match(await dialog.innerText(), /2 个单元格/);
  assert.match(await dialog.innerText(), /未勾选的字段/);
  assert.match(await dialog.innerText(), /未选备注52/);
  assert.doesNotMatch(await dialog.innerText(), /未选备注2"/);
  assert.ok(await fits());
  await confirmUpdate.check();
  await page.keyboard.press('Escape');
  await click('复核已选');
  assert.ok(!await confirmUpdate.isChecked());
  await confirmUpdate.check();
  await applyTwo.click();
  const update = await request('update');
  assert.deepEqual(update.payload, { ...target, action:'update', token:'large-review',
    selection:[{position:2,fields:['qty']},{position:52,fields:['note']}] });
  await progress(update.requestId,'write',1,2);
  await status.filter({hasText:/写入.*1/}).waitFor();
  await progress(update.requestId,'commit',2,2);
  assert.ok(await button('停止导入').isDisabled());
  await page.keyboard.press('Escape');
  assert.ok(await dialog.isVisible());
  await finish(update.requestId,{success:true,importedCount:2});
  await dialog.waitFor({state:'hidden'});
  assert.equal(await page.evaluate(()=>window.imported),2);
  await page.evaluate(() => { document.documentElement.dataset.cbTheme = 'light'; });
  const compareFile = async (id, restriction) => {
    await openFile(id);
    await click('核对差异');
    const req = await request('compare');
    assert.deepEqual(req.payload.match, primary);
    const token = id + '-report';
    await finish(req.requestId, reviewPage(token,primary,1,'all',restriction));
    await filterField.waitFor();
    return token;
  };
  await beginReview({readOnly:true});
  const ro = await compareFile('read-only');
  assert.equal(await dialog.getByRole('checkbox').count(),0);
  assert.equal(await button('复核已选').count(),0);
  await click('下一页');
  await readPage(2,'all',ro,primary);
  await dialog.getByRole('cell',{name:'52',exact:true}).waitFor();
  await finish(await startExport(ro,'all',[]),{success:true,exportedCount:34817});
  await dialog.getByText('已导出 34,817 条记录。',{exact:true}).waitFor();
  assert.equal(await button('复核已选').count(),0);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  const releaseReport = async token => assert.deepEqual((await request('discard-review')).payload,
    {...target,action:'discard-review',token});
  await releaseReport(ro);
  await beginReview();
  await openFile('unused');
  await click('重新选择');
  await releaseReport('unused');
  const restricted = await compareFile('restricted','当前连接仅支持核对。');
  assert.equal(await dialog.getByRole('checkbox').count(),0);
  assert.match(await dialog.innerText(),/仅支持核对/);
  await click('返回表格');
  await releaseReport(restricted);
  await beginReview();
  const expired = await compareFile('expired');
  await finish(await startExport(expired,'all',[]),{success:false,reviewExpired:true,error:'授权已过期。'});
  await button('选择文件并预览').waitFor();
  assert.equal(await filterField.count(),0);
  assert.equal(await exportReview.count(),0);
  await openFile('bad-field');
  await click('核对差异');
  const bad = await request('compare');
  const badReport = reviewPage('hidden',primary);
  badReport.csvReview.rows[0].cells[0].field = 'code';
  await finish(bad.requestId,badReport);
  await releaseReport('hidden');
  assert.equal(await filterField.count(),0);
  const invalidPage = await compareFile('invalid-page');
  await click('下一页');
  const wrong = await request('page');
  await finish(wrong.requestId,reviewPage(invalidPage,primary,1,'all'));
  await releaseReport(invalidPage);
  await alert.filter({hasText:/重新选择/}).waitFor();
  assert.equal(await filterField.count(),0);
  const cancelPage = await compareFile('cancel-page');
  await click('下一页');
  const inFlight = await request('page');
  await click('停止导入');
  assert.equal(await page.evaluate(()=>window.stopped), inFlight.requestId);
  await finish(inFlight.requestId,reviewPage(cancelPage,primary,2,'all'));
  await releaseReport(cancelPage);
  await button('选择文件并预览').waitFor();
  const cap = await compareFile('limit');
  await filterField.selectOption('changed');
  await readPage(1,'changed',cap,primary);
  for(let i=1;i<=10;i++) {
    if(i>1) { await click('下一页'); await readPage(i,'changed',cap,primary); }
    await page.getByLabel('勾选本页 qty',{exact:true}).check();
  }
  assert.match(await dialog.innerText(), /500\s*\/\s*500/);
  assert.ok(await rowField(452,'note').isEnabled());
  await click('下一页');
  await readPage(11,'changed',cap,primary);
  await rowField(502,'qty').waitFor();
  assert.equal(await dialog.getByRole('row').count(),3);
  assert.ok(await button('下一页').isDisabled());
  assert.ok(await rowField(502,'qty').isDisabled());
  await click('清空选择');
  await rowField(502,'qty').check();
  await click('复核已选');
  await confirmUpdate.check();
  await click('确认更新 1 条');
  const attempted = await request('update');
  await finish(attempted.requestId,{success:false,error:'提交结果未知，请先核对目标表，不要重复提交。'});
  await alert.filter({hasText:'不要重复提交'}).waitFor();
  assert.equal(await rowField(502,'qty').count(),0);
  await compareFile('rollback');
  await rowField(3,'qty').check();
  await click('复核已选');
  await confirmUpdate.check();
  await click('确认更新 1 条');
  const cancelUpdate = await request('update');
  await progress(cancelUpdate.requestId,'write',1,1);
  await click('停止导入');
  assert.equal(await page.evaluate(()=>window.stopped),cancelUpdate.requestId);
  await finish(cancelUpdate.requestId,{success:false,canceled:true});
  await alert.filter({hasText:'已取消更新'}).waitFor();
  assert.equal(await filterField.count(),0);
  const locking = await compareFile('lock');
  await click('下一页');
  const latePage = await request('page');
  await page.evaluate(()=>window.dismiss());
  await dialog.waitFor({state:'hidden'});
  assert.equal(await page.evaluate(()=>window.stopped),latePage.requestId);
  await finish(latePage.requestId,reviewPage(locking,primary,2,'all'));
  await releaseReport(locking);
  assert.equal(await page.evaluate(()=>window.imported),2);
  assert.deepEqual(await page.evaluate(()=>window.requests),[]);
  assert.deepEqual(errors, []);
  console.log('PASS — strict CSV append, key review, paging, filtered Excel export, update limits, read-only, cancel and stale grants');
} finally {
  await browser.close();
}

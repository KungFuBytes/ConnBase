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
      import { ImportModal } from '../src/renderer/components/modals/ImportModal';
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
        if (request.action === 'discard') return Promise.resolve({ success: true });
        return new Promise(resolve => window.pending.set(request.requestId, resolve));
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
  assert.deepEqual(errors, []);
  console.log('PASS — large CSV eligibility, keys, mappings, progress, cancel, strict append, uncertain commit and stale grants');
} finally {
  await browser.close();
}

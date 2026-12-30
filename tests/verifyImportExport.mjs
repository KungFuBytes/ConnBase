// node tests/verifyImportExport.mjs — real dialogs, I/O and disposable in-memory SQLite.
// Playwright replaces the Electron transport and native file pickers only.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build as bundle } from 'esbuild';
import { readSheet } from 'read-excel-file/universal-single-thread';
import { chromium } from 'playwright';
import { build } from 'vite';

const root = await mkdtemp(join(tmpdir(), 'connbase-io-ui-'));
const input = join(root, 'source.csv');
const output = join(root, 'export.json');
let browser, adapter;
try {
  const main = join(root, 'io.cjs');
  await bundle({
    stdin: { resolveDir: process.cwd(), contents: `
      export { exportDatasetToFile, handleImportRequest } from './src/main/io/importExport';
      export { SqliteAdapter } from './plugins/connectors/sqlite/adapter';
    ` },
    bundle: true, platform: 'node', outfile: main, loader: { '.wasm': 'dataurl' },
  });
  const { exportDatasetToFile, handleImportRequest, SqliteAdapter } = createRequire(import.meta.url)(main);
  adapter = new SqliteAdapter({ filePath: ':memory:' });
  await adapter.connect();
  const session = { config: { type: 'sqlite' } };
  const registry = { getSession: () => session, getSqlAdapter: () => adapter };
  assert.equal((await adapter.executeQuery("CREATE TABLE codes(code TEXT PRIMARY KEY, qty INTEGER DEFAULT 5); INSERT INTO codes VALUES ('001', 1), ('002', 2), ('003', 3)")).hasError, false);

  const entry = resolve('tests/ioDialogHarness.tsx');
  const { output: assets } = await build({
    logLevel: 'error', build: { write: false, rollupOptions: { input: entry } },
    plugins: [{
      name: 'io-dialog-test',
      resolveId: id => id === entry ? id : undefined,
      load: id => id !== entry ? undefined : `
        import { useState } from 'react';
        import { createRoot } from 'react-dom/client';
        import '../src/renderer/index.css';
        import { ExportModal } from '../plugins/workbenches/data/src/renderer/components/modals/ExportModal';
        import { ImportModal } from '../plugins/workbenches/data/src/renderer/components/modals/ImportModal';
        window.nexusApi = { io: { exportData: window.doExport, importData: window.doImport, onProgress: () => () => {} } };
        function App() {
          const [mode, setMode] = useState(null);
          const target = { connectionId: 'test', database: 'main', tableOrCollection: 'codes', dbType: 'sqlite', onClose: () => setMode(null) };
          return <>
            <button onClick={() => setMode('empty')}>空页</button>
            <button onClick={() => setMode('data')}>导出</button>
            <button onClick={() => setMode('import')}>导入</button>
            <ExportModal {...target} open={mode === 'data' || mode === 'empty'}
              currentRows={mode === 'data' ? [{code:'001',qty:1}] : []}
              selectedRows={mode === 'data' ? [{code:'001',qty:1}] : []}
              matching={mode === 'data' ? { whereClause:'qty <= 2', sortColumn:'qty', sortDirection:'DESC', totalRows:2 } : undefined} />
            <ImportModal {...target} open={mode === 'import'} onImported={() => {}} />
          </>;
        }
        createRoot(document.getElementById('root')).render(<App />);
      `,
    }],
  });
  browser = await chromium.launch();
  const page = await browser.newPage({ offline: true, viewport: { width: 960, height: 630 } });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const report = join(root, '差异报告.xlsx');
  await page.exposeFunction('doExport', async req => ({
    success: true, ...await exportDatasetToFile(req.scope === 'review' ? report : output, req, registry),
  }));
  await page.exposeFunction('doImport', async req => {
    try { return await handleImportRequest(req, registry, async () => input); }
    catch (error) { return { success: false, error: error.message }; }
  });
  await page.route('http://localhost/', r => r.fulfill({contentType:'text/html',body:'<!doctype html><html lang="zh-CN"><body><div id="root"></div></body></html>'}));
  await page.goto('http://localhost/');
  await page.addStyleTag({ content: assets.find(a => a.type === 'asset' && a.fileName.endsWith('.css')).source });
  await page.addScriptTag({ type: 'module', content: assets.find(a => a.isEntry).code });
  const button = name => page.getByRole('button', { name, exact: true });
  const click = name => button(name).click();
  const dialog = page.getByRole('dialog');
  await click('空页');
  assert.ok(await button('选择路径并导出').isDisabled());
  await page.getByRole('radio', { name: /整表/ }).check();
  await page.keyboard.press('Escape');
  assert.ok(await button('空页').evaluate(node => node === document.activeElement));
  await click('空页');
  assert.ok(await page.getByRole('radio', { name: /当前页/ }).isChecked());
  await click('取消');
  await click('导出');
  assert.ok(await page.getByRole('radio', { name: /选中行/ }).isChecked());
  await page.getByRole('radio', { name: /全部匹配行/ }).check();
  await page.getByLabel('导出格式').selectOption('json');
  await click('选择路径并导出');
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(JSON.parse(await readFile(output, 'utf8')).map(row => row.code), ['002', '001']);

  await writeFile(input, '编号,qty\n00004,1\n00005\n');
  await click('导入');
  await click('选择文件并预览');
  await page.getByRole('alert').filter({ hasText: '第 3 行' }).waitFor();
  await writeFile(input, '编号,qty\n00004,007\n00005,008\n');
  await click('选择文件并预览');
  await button('确认导入 2 条').waitFor();
  assert.ok(await button('确认导入 2 条').isDisabled());
  assert.equal((await adapter.getAllRows('main', 'codes')).length, 3);
  await page.getByLabel('编号 的目标字段').selectOption({ label: 'code TEXT' });
  await page.getByLabel('qty 的转换方式').selectOption('integer');
  await page.getByRole('cell', { name: '7', exact: true }).waitFor();
  await page.evaluate(() => { document.documentElement.dataset.cbTheme = 'dark'; });
  await page.setViewportSize({ width: 390, height: 450 });
  await page.getByLabel('切换预览记录').selectOption('1');
  await page.getByRole('cell', { name: '8', exact: true }).waitFor();
  assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth));
  await click('确认导入 2 条');
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual((await adapter.getAllRows('main', 'codes')).slice(-2), [{ code: '00004', qty: 7 }, { code: '00005', qty: 8 }]);
  await writeFile(input, 'code,qty\n00004,12\n00005,\n00006,9\n');
  await click('导入');
  await page.getByLabel('导入方式').selectOption('update');
  await click('选择文件并预览');
  await click('核对差异');
  await page.getByRole('cell', { name: '未匹配', exact: true }).waitFor();
  await page.getByRole('cell', { name: '无变化', exact: true }).waitFor();
  await page.getByLabel('勾选所有 qty').check();
  await button('确认更新 1 条').waitFor();
  await click('导出差异报告');
  await button('确认更新 1 条').waitFor();
  await page.waitForFunction(() => !document.querySelector('dialog button[aria-busy="true"]'));
  const details = await readSheet(await readFile(report));
  assert.deepEqual(details.slice(1).map(row => row[1]), ['有差异', '无变化', '未匹配']);
  assert.equal(details[1][6], '是');
  await adapter.executeQuery("UPDATE codes SET qty=9 WHERE code='00004'");
  await click('复核已选');
  await page.getByRole('cell', { name: '冲突', exact: true }).waitFor();
  assert.ok(await button('确认更新 0 条').isDisabled());
  assert.deepEqual((await adapter.getAllRows('main', 'codes')).slice(-2), [{ code: '00004', qty: 9 }, { code: '00005', qty: 8 }]);
  assert.deepEqual(errors, []);
  console.log('PASS — export scope, file contents, preview, mapping, focus, narrow layout and SQLite readback');
} finally {
  await browser?.close();
  await adapter?.disconnect();
  await rm(root, { recursive: true, force: true });
}

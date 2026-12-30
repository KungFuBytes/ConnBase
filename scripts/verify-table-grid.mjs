// Exercise the real grid and tab store using disposable rows and a simulated Electron bridge.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { build } from 'esbuild';
import { build as buildStyles } from 'vite';

const bundle = await build({
  stdin: { loader: 'tsx', resolveDir: process.cwd(), contents: `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { TabBar } from './src/renderer/components/layout/TabBar';
    import { TableDataTab } from './src/renderer/components/workbench/TableDataTab';
    import { useAppStore } from './src/renderer/store/useAppStore';

    const state = useAppStore.getState();
    useAppStore.setState({
      statuses: { c: { status: 'connected' } },
      connections: [{ id: 'c', name: 'Test', type: 'sqlite', updatedAt: '1' }],
      sqlTrees: { c: { databases: [{ name: 'main', tables: [
        { name: 'orders', type: 'table' }, { name: 'copy', type: 'table' },
      ] }] } },
    });
    const tab = { connectionId: 'c', kind: 'sql-table', dbType: 'sqlite', database: 'main' };
    const open = table => state.openTab({ ...tab, table, title: table });
    open('orders');
    const requests = [], writes = [];
    const test = window.gridTest = { open, requests, writes };
    test.reconnect = () => useAppStore.setState({ statuses: { c: { status: 'connected' } } });
    window.nexusApi = {
      window: {
        reportGridDrafts: dirty => { test.dirty = dirty; },
        onReviewGridDrafts: fn => { test.requestClose = fn; return () => {}; },
        close: () => { test.closed = true; },
      },
      io: {
        exportData: async request => {
          test.exported = request;
          return { success: true, rowCount: request.rows.length, filePath: 'comparison.json' };
        },
        onProgress: fn => { test.progress = fn; return () => { test.progress = null; }; },
        cancelJob: async id => test.stop(id),
        compareRows: async req => {
          if (req.action === 'sqlitePage') return { kind: 'sqlitePage', rows: [
            { tenant: 'A', id: 1, name: req.source.table === 'copy' ? 'remote' : 'row1', note: null },
            { tenant: 'A', id: 2, name: 'same', note: null },
          ] };
          if (req.action === 'release') { test.released = req.token; return { kind: 'released' }; }
          if (req.action === 'fields') { test.fieldMapping = req.mapping; return { kind: 'fields', fields: ['name'] }; }
          if (req.action === 'compare') {
            test.fullRequest = req;
            if (!test.stopped) return new Promise(resolve => {
              test.progress({ requestId: req.requestId, phase: 'preview', tableIndex: 0, rows: 128, total: 120000 });
              test.stop = id => {
                if (id === req.requestId) { test.stopped = true; resolve({ kind: 'canceled' }); }
              };
            });
            return {
              kind: 'report', token: 'session', match: { kind: 'primary' }, ignored: [], mapping: { kind: 'names' },
              keys: ['tenant', 'id'], fields: ['name'], excluded: test.enableSync ? [] : ['note'],
              sync: test.enableSync ? { production: false } : { production: false, disabled: '两表字段不一致，仅支持对比。' },
              counts: { left: 50, right: 0, same: 119949, changed: 1 }, leftRows: 120000, rightRows: 119950,
            };
          }
          if (req.action === 'export') {
            test.largeExport = req;
            return { kind: 'export', format: req.format, rows: 1 };
          }
          if (req.action === 'syncPreview') return {
            kind: 'syncPreview', approval: 'review', production: false, expiresAt: Date.now() + 60000,
            insert: 0, update: 1, fields: ['name'], rows: [{ id: 'changed-row', action: 'update', fields: ['name'] }],
          };
          if (req.action === 'syncApply') {
            test.applied = req;
            return { kind: 'synced', insert: 0, update: 1 };
          }
          const filtered = req.filter === 'changed' || req.query === 'latest';
          const rows = req.page === 2 || filtered
            ? [{ key: { tenant: 'A', id: 119999 }, status: 'changed', different: ['name'],
                 left: { tenant: 'A', id: 119999, name: 'old' }, right: { tenant: 'A', id: 119999, name: 'latest' } }]
            : Array.from({ length: 50 }, (_, id) => ({ key: { tenant: 'A', id }, status: 'left',
                different: [], left: { tenant: 'A', id, name: 'local' } }));
          const rowIds = rows.map(row => test.enableSync && row.status === 'changed' ? 'changed-row' : null);
          return { kind: 'page', page: req.page, matched: filtered ? 1 : 51, rows, rowIds };
        },
      },
      sql: {
        getTableStructure: async (id, database, table) => ({
          database, table, columns: ['tenant', 'id', 'name', 'note'].map((name, i) => ({
            name, type: 'TEXT', primaryKey: i < 2, nullable: i === 3,
          })),
        }),
        executeQuery: async (id, sql) => {
          const rows = sql.includes('temp.sqlite_master') ? [{ cb_main: 1 }] : [{ cb_count: 2 }];
          return { results: [{ sql, rows, rowCount: rows.length }], hasError: false };
        },
        getSchemaTree: async () => ({ databases: [] }),
        getTableData: async req => {
          requests.push(req);
          if (test.failRead) throw Error('read failed');
          return {
            rows: [{ tenant: 'A', id: req.page, name: 'row' + req.page, note: null }],
            page: req.page, pageSize: req.pageSize, totalRows: 202, durationMs: 2,
            columns: ['tenant', 'id', 'name', 'note'].map((name,i) =>
              ({ name, type: 'TEXT', primaryKey: req.table !== 'noKey' && i < 2, nullable: i === 3 })),
          };
        },
        applyMutations: async req => {
          writes.push(req);
          if (test.reject) throw Error('IPC rejected');
          if (test.conflict) return { success: false, error: '原值变化' };
          return { success: true, affectedRows: req.mutations.length };
        },
      }
    };
    function Workspace() {
      const tabs = useAppStore(s => s.tabs), active = useAppStore(s => s.activeTabId);
      return <main className="h-full flex flex-col"><TabBar />
        {tabs.map(t => <div key={t.id} className={t.id === active ? 'flex-1 min-h-0' : 'hidden'}>
          <TableDataTab tab={t} />
        </div>)}
      </main>;
    }
    createRoot(document.getElementById('root')).render(<React.StrictMode><Workspace /></React.StrictMode>);
  ` },
  bundle: true, write: false, loader: { '.css': 'empty' }, define: { 'process.env.NODE_ENV': '"development"' },
});
const styles = await buildStyles({
  logLevel: 'error',
  build: { write: false, rollupOptions: { input: 'src/renderer/index.css' }, sourcemap: false },
});

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1024, height: 660 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('http://localhost/', route => route.fulfill({
    contentType: 'text/html', body: '<!doctype html><html lang="zh-CN"><body><div id="root"></div></body></html>',
  }));
  await page.goto('http://localhost/');
  await page.addStyleTag({ content: styles.output.find(entry => entry.fileName.endsWith('.css')).source });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const button = name => page.getByRole('button', { name, exact: true });
  const click = name => button(name).click();
  const dialog = page.getByRole('dialog');
  const cell = text => page.getByRole('cell', { name: text, exact: true });
  const edit = async (from, to) => {
    await cell(from).dblclick();
    const input = page.getByLabel('编辑 name', { exact: true });
    await input.fill(to);
    await input.press('Enter');
    await cell(to).waitFor();
  };
  await cell('A').dblclick();
  assert.equal(await page.getByLabel('编辑 tenant').count(), 0);
  const note = page.getByLabel('编辑 note', { exact: true });
  await cell('NULL').dblclick();
  await note.press('Enter');
  assert.equal(await page.evaluate(() => gridTest.dirty), false);
  await cell('NULL').dblclick();
  await note.fill('x');
  await note.fill('');
  await click('下一页');
  await dialog.waitFor();
  await click('取消');
  await click('预览 SQL (1)');
  await dialog.getByText('""', { exact: true }).waitFor();
  await dialog.locator('footer').getByRole('button', { name: '关闭' }).click();
  await click('撤销');
  await cell('NULL').waitFor();
  await edit('row1', '草稿');
  assert.equal(await page.evaluate(() => gridTest.dirty), true);
  await click('对比表数据');
  await page.getByLabel('右方表', { exact: true }).selectOption('copy');
  await click('开始对比');
  await page.getByText(/已读取两表全部行/).waitFor();
  await dialog.getByText('name = "remote"', { exact: true }).waitFor();
  await page.getByLabel('对比结果类型').selectOption('same');
  assert.equal(await button('导出筛选后差异 JSON (0)').isDisabled(), true);
  await page.getByLabel('对比结果类型').selectOption('changed');
  await page.getByLabel('搜索对比结果').fill('remote');
  await click('导出筛选后差异 JSON (1)');
  await dialog.getByText(/已导出 1 条差异/).waitFor();
  assert.deepEqual(await page.evaluate(() => gridTest.exported.rows.map(r => r.status)), ['changed']);
  await click('大表全量对比');
  await page.setViewportSize({ width: 390, height: 610 });
  await click('开始全表对比');
  await dialog.getByText(/读取左方 · 128 \/ 120000 行/).waitFor();
  await click('停止任务');
  await dialog.getByText('操作已取消。').waitFor();
  await click('开始全表对比');
  await dialog.getByText('匹配 51 条').waitFor();
  assert.equal(await page.evaluate(() => gridTest.fullRequest.left.table), 'orders');
  assert.deepEqual(await page.evaluate(() => gridTest.fullRequest.mapping), { kind: 'names' });
  assert.deepEqual(await page.evaluate(() => gridTest.fullRequest.ignored), []);
  assert.equal(await page.evaluate(() => gridTest.fullRequest.right.table), 'copy');
  assert.deepEqual(await page.evaluate(() => gridTest.fullRequest.match), { kind: 'primary' });
  assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
  await click('差异下一页');
  await dialog.getByText('name = "latest"', { exact: true }).waitFor();
  await page.getByLabel('差异类型').selectOption('changed');
  await dialog.getByText('匹配 1 条').waitFor();
  const search = page.getByLabel('搜索全表差异');
  await search.fill('latest');
  assert.equal(await button('导出匹配差异 JSON (1)').isDisabled(), true);
  await search.press('Enter');
  await click('导出匹配差异 JSON (1)');
  await dialog.getByText('已导出 1 条差异。').waitFor();
  assert.equal(await page.evaluate(() => gridTest.largeExport.format), 'json');
  assert.equal(await page.evaluate(() => gridTest.largeExport.filter), 'changed');
  assert.equal(await page.evaluate(() => gridTest.largeExport.query), 'latest');
  const format = page.getByLabel('差异导出格式', { exact: true });
  assert.equal(await format.inputValue(), 'json');
  await format.selectOption('xlsx');
  await dialog.getByText(/每个字段一行.*32 MiB/).waitFor();
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
  await click('导出匹配差异 Excel (1)');
  await dialog.getByText('已导出 1 条差异。').waitFor();
  const { requestId, ...exported } = await page.evaluate(() => gridTest.largeExport);
  assert.ok(requestId);
  assert.deepEqual(exported, { action: 'export', token: 'session', query: 'latest', filter: 'changed', format: 'xlsx' });
  await click('返回选表');
  assert.equal(await page.evaluate(() => gridTest.released), 'session');
  // Same-connection DML must retain the catalog used by the parent table picker.
  await page.evaluate(() => { gridTest.enableSync = true; });
  await click('大表全量对比');
  await click('开始全表对比');
  await page.getByLabel('差异类型').selectOption('changed');
  await page.getByLabel('同步 {"tenant":"A","id":119999}', { exact: true }).check();
  await click('预览同步');
  await page.getByLabel('已核对右方目标、主键和写入值').check();
  await click('确认同步 1 行');
  await dialog.getByText(/已同步 1 行 · 新增 0 · 更新 1.*手动刷新/).waitFor();
  assert.equal(await page.evaluate(() => gridTest.applied.confirmTable), 'copy');
  assert.equal(await button('预览同步').count(), 0);
  await click('返回选表');
  assert.equal(await page.getByLabel('右方表').inputValue(), 'copy');
  await click('大表全量对比');
  await click('选择忽略列');
  await page.getByLabel('忽略列 name', { exact: true }).check();
  assert.deepEqual(await page.evaluate(() => gridTest.fieldMapping), { kind: 'names' });
  await dialog.getByText(/已忽略 1 列：name/).waitFor();
  await click('返回选表');
  await click('大表全量对比');
  await click('开始全表对比');
  await dialog.getByText('匹配 51 条').waitFor();
  assert.deepEqual(await page.evaluate(() => gridTest.fullRequest.ignored), []);
  await page.evaluate(() => gridTest.reconnect());
  await dialog.getByText('连接或表已变化，请重新选表对比。').waitFor();
  assert.equal(await dialog.getByText('匹配 51 条').count(), 0);
  await page.setViewportSize({ width: 1024, height: 660 });
  assert.equal(await page.evaluate(() => gridTest.writes.length), 0);
  await click('返回表格');
  await cell('草稿').waitFor();
  await click('撤销');
  await cell('row1').waitFor();
  await click('重做');
  await cell('草稿').waitFor();
  await page.keyboard.press('Control+z');
  await cell('row1').waitFor();
  await page.keyboard.press('Control+Shift+z');
  await cell('草稿').waitFor();
  await cell('NULL').dblclick();
  await page.getByLabel('编辑 note').fill('待撤销');
  await page.getByLabel('编辑 note').press('Enter');
  await click('新增行');
  await click('预览 SQL (2)');
  await dialog.getByText('"row1"', { exact: true }).waitFor();
  await dialog.getByText('"草稿"', { exact: true }).waitFor();
  await click('撤销字段 note');
  await click('撤销第 2 项');
  await dialog.locator('footer').getByRole('button', { name: '关闭' }).click();
  await cell('NULL').waitFor();
  await page.getByLabel('选择第 1 行').check();
  await click('标记删除 (1)');
  await click('预览 SQL (1)');
  await click('撤销第 1 项');
  await cell('草稿').waitFor();
  await click('撤销');
  assert.match(await cell('草稿').evaluate(el => el.closest('tr').className), /line-through/);
  await click('重做');
  assert.doesNotMatch(await cell('草稿').evaluate(el => el.closest('tr').className), /line-through/);
  const before = await page.evaluate(() => gridTest.requests.length);
  for (const action of [
    () => click('下一页'), () => click('刷新数据'), () => click('筛选'), () => click('导入'),
    () => page.getByLabel('每页行数').selectOption('50'), () => page.getByRole('columnheader', { name: /name/ }).click(),
    () => click('关闭标签页 orders'), () => page.evaluate(() => gridTest.requestClose('window')),
    () => page.evaluate(() => gridTest.requestClose('reload')),
  ]) {
    await action();
    await dialog.waitFor();
    assert.equal(await dialog.getByRole('button', { name: '取消' }).evaluate(el => document.activeElement === el), true);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await cell('草稿').waitFor();
    assert.equal(await page.evaluate(() => gridTest.requests.length), before);
  }
  await page.evaluate(() => { gridTest.conflict = true; });
  await click('下一页');
  await click('提交并继续');
  await page.getByText(/草稿已保留.*原值变化/).waitFor();
  assert.deepEqual(await page.evaluate(() => gridTest.writes[0].mutations), [
    { type: 'update', primaryKeys: { tenant: 'A', id: 1 }, changes: { name: '草稿' }, originalValues: { name: 'row1' } },
  ]);
  await page.evaluate(() => { gridTest.conflict = false; gridTest.reject = true; });
  await click('提交变更');
  await page.getByText(/草稿已保留.*IPC rejected/).waitFor();
  await page.evaluate(() => { gridTest.reject = false; document.documentElement.dataset.cbTheme = 'dark'; });
  await click('下一页');
  await click('提交并继续');
  await cell('row2').waitFor();
  assert.equal(await page.evaluate(() => gridTest.dirty), false);
  await click('新增行');
  await click('上一页');
  await click('放弃变更');
  await cell('row1').waitFor();
  assert.equal(await button('撤销').count(), 0);
  await click('组合筛选');
  await page.getByLabel('字段 1').selectOption('name');
  await page.getByLabel('条件值 1').fill("O'Brien");
  await click('添加条件');
  await page.getByLabel('字段 2').selectOption('note');
  await page.getByLabel('运算符 2').selectOption('IS NULL');
  await click('应用筛选');
  await dialog.waitFor({ state: 'hidden' });
  const filter = `"name" = 'O''Brien' AND "note" IS NULL`;
  assert.equal(await page.evaluate(() => gridTest.requests.at(-1).whereClause), filter);
  assert.equal(await page.getByLabel('WHERE', { exact: true }).inputValue(), filter);
  await click('组合筛选');
  await page.getByLabel('条件值 1').fill("x';DELETE FROM orders");
  assert.equal(await button('应用筛选').isDisabled(), true);
  await click('清除筛选');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => gridTest.requests.at(-1).whereClause), undefined);
  await page.getByLabel('选择第 1 行').check();
  await click('标记删除 (1)');
  await page.evaluate(() => { gridTest.failRead = true; });
  await click('提交变更');
  await page.getByText(/加载失败.*read failed/).waitFor();
  assert.equal(await button('提交变更').count(), 0);
  assert.equal(await button('导出').isDisabled(), true);
  assert.deepEqual(await page.evaluate(() => gridTest.writes.at(-1).mutations), [
    { type: 'delete', primaryKeys: { tenant: 'A', id: 1 }, originalValues: { name: 'row1', note: null } },
  ]);
  await page.evaluate(() => { gridTest.failRead = false; });
  await click('刷新数据');
  await edit('row1', '保留');
  await page.evaluate(() => gridTest.open('noKey'));
  await page.getByText(/只读.*缺少可靠的主键/).waitFor();
  await cell('row1').dblclick();
  assert.equal(await page.getByLabel('编辑 name').count(), 0);
  await page.getByRole('checkbox', { name: '选择第 1 行' }).check();
  assert.ok(await button('标记删除 (1)').isDisabled());
  assert.ok(await button('新增行').isDisabled());
  assert.ok(await button('复制选中行').isEnabled());
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { gridTest.copied = text; } } });
  });
  await click('复制选中行');
  assert.equal(await page.evaluate(() => gridTest.copied), 'A\t1\trow1\tNULL');
  await click('关闭标签页 orders');
  await click('取消');
  await cell('保留').waitFor();
  await page.evaluate(() => gridTest.requestClose('window'));
  await click('放弃变更');
  assert.equal(await page.evaluate(() => gridTest.closed && !gridTest.dirty), true);
  assert.deepEqual(errors, []);
  console.log('PASS — composite keys, full comparison, cancellation, difference filters, export, read-only copy, draft history, per-field preview, guarded navigation, conflicts and window close');
} finally {
  await browser.close();
}

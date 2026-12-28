// In-memory tree, two SQL sessions and a metadata-only IPC bridge. No database or saved profile.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { build } from 'vite';
import { chromium } from 'playwright';

const entry = resolve('tests/syntheticStructureDiff.tsx');
const bundle = await build({
  logLevel: 'error', build: { write: false, rollupOptions: { input: entry } },
  plugins: [{
    name: 'synthetic-structure-diff',
    resolveId(id) { if (id === entry) return entry; },
    load(id) {
      if (id === entry) return `
        import { createRoot } from 'react-dom/client';
        import '../src/renderer/index.css';
        import { ObjectTree } from '../src/renderer/components/layout/ObjectTree';
        import { useAppStore } from '../src/renderer/store/useAppStore';
        const mysql = { id: 'outside', type: 'mysql', env: 'dev', name: 'MySQL' };
        const source = { id: 'one', type: 'postgresql', env: 'dev', name: 'Source' };
        const target = { id: 'two', type: 'postgresql', env: 'prod', name: 'Target' };
        const tree = { databases: [{ name: 'db', schemas: ['public', 'other'].map(name => ({
          name, tables: [{ name: 'items', type: 'table' }], views: [],
        })) }] };
        useAppStore.setState({
          connections: [source, target, mysql], sqlTrees: { one: tree, two: tree },
          statuses: Object.fromEntries([source, target, mysql].map(c => [c.id, { status: 'connected' }])),
        });
        window.tabs = () => useAppStore.getState().tabs;
        window.calls = 0;
        window.nexusApi = { sql: {
          getTableStructure: async (id, database, table, schema) => {
            window.calls++;
            const columns = [{ name: 'id', type: 'integer', primaryKey: true, nullable: false, defaultValue: null }];
            if (id === 'one') columns.push({ name: window.drift ? 'changed' : 'description', type: 'text',
              primaryKey: false, nullable: true, defaultValue: null });
            return { database, table, schema, columns, indexes: [], foreignKeys: [], ddl: '' };
          },
        }};
        createRoot(document.getElementById('root')).render(<ObjectTree connection={source} filter="" />);
      `;
    },
  }],
});
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ offline: true });
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.setContent('<div id="root"></div>');
  for (const item of bundle.output) {
    if (item.fileName.endsWith('.css')) await page.addStyleTag({ content: item.source });
    if (item.type === 'chunk' && item.isEntry) await page.addScriptTag({ content: item.code, type: 'module' });
  }
  const dialog = page.getByRole('dialog');
  const click = name => dialog.getByRole('button', { name, exact: true }).click();
  await page.getByText('items', { exact: true }).first().click({ button: 'right' });
  const connection = dialog.getByLabel('目标连接 *');
  assert.doesNotMatch(await connection.innerText(), /MySQL/);
  await connection.selectOption('two');
  await dialog.getByLabel('目标数据库 *').selectOption('db');
  await dialog.getByLabel('目标 Schema *').selectOption({ label: 'other' });
  await dialog.getByLabel('目标表 *').selectOption('items');
  await click('对比结构');
  await dialog.getByRole('checkbox').check();
  await dialog.getByText(/ALTER TABLE "other"."items" ADD COLUMN "description" text/).waitFor();
  await page.evaluate(() => { window.drift = true; });
  await click('在目标库审阅 SQL');
  await dialog.getByText(/结构差异已发生变化/).waitFor();
  assert.deepEqual(await page.evaluate(() => window.tabs()), []);
  assert.equal(await dialog.getByRole('checkbox').isChecked(), false);
  await page.setViewportSize({ width: 450, height: 610 });
  await page.evaluate(() => { document.documentElement.dataset.cbTheme = 'dark'; });
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
  await dialog.getByRole('checkbox').check();
  await click('在目标库审阅 SQL');
  await dialog.waitFor({ state: 'hidden' });
  const [opened] = await page.evaluate(() => window.tabs());
  assert.equal(opened.connectionId, 'two');
  assert.equal(opened.database, 'db');
  assert.equal(opened.schema, 'other');
  assert.equal(opened.kind, 'sql-query');
  assert.match(opened.initialSql, /ALTER TABLE "other"."items" ADD COLUMN "changed" text;/);
  assert.equal(await page.evaluate(() => window.calls), 6);
  assert.deepEqual(errors, []);
  console.log('Table comparison, schema selection, stale review guard and target query tab passed.');
} finally { await browser.close(); }

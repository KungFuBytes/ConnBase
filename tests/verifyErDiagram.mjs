// Offline renderer acceptance for ER navigation and export. Uses only in-memory metadata.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { build } from 'vite';
import { chromium } from 'playwright';

const entry = resolve('tests/syntheticErDiagram.tsx');
const bundle = await build({
  logLevel: 'error', build: { write: false, rollupOptions: { input: entry } },
  plugins: [{
    name: 'synthetic-er-diagram',
    resolveId(id) { if (id === entry) return entry; },
    load(id) {
      if (id === entry) return `
        import { createRoot } from 'react-dom/client';
        import '../src/renderer/index.css';
        import { ErDiagramTab } from '../plugins/workbenches/data/src/renderer/components/workbench/ErDiagramTab';
        import { useAppStore } from '../src/renderer/store/useAppStore';
        useAppStore.setState({ openTab: tab => { window.opened = tab; } });
        window.calls = [];
        let fail = true;
        const same = { name: 'same', type: 'table' };
        const many = Array.from({ length: 215 }, (_, i) => ({ name: 'data' + i, type: 'table' }));
        window.nexusApi = { sql: {
          getSchemaTree: async () => ({ databases: [{ name: 'db', schemas: [
            { name: 'one', tables: [same, ...many], views: [] },
            { name: 'two', tables: [same], views: [] },
          ] }] }),
          getTableStructure: async (connectionId, database, table, schema) => {
            window.calls.push([table, schema]);
            if (fail && table === 'data0') { fail = false; throw Error('读取失败示例'); }
            const columns = [{ name: 'id', type: 'bigint', primaryKey: true }];
            if (table === 'data1') {
              for (let i = 0; i < 100; i++) columns.push({ name: 'field' + i, type: 'text' });
            }
            const foreignKeys = table === 'same' && schema === 'one'
              ? [{ column: 'id', name: 'link', referencedSchema: 'two', referencedTable: 'same', referencedColumn: 'id' }] : [];
            return { database, table, schema, columns, foreignKeys };
          },
        }};
        window.URL.createObjectURL = blob => { blob.text().then(svg => { window.svg = svg; }); return 'blob:test'; };
        HTMLAnchorElement.prototype.click = () => {};
        Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.mermaid = text; } } });
        createRoot(document.getElementById('root')).render(
          <ErDiagramTab tab={{ connectionId: 'example', database: 'db', dbType: 'postgresql' }}/>
        );
      `;
    },
  }],
});
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ offline: true, viewport: { width: 1160, height: 680 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.setContent('<div id="root"></div>');
  for (const item of bundle.output) {
    if (item.fileName.endsWith('.css')) await page.addStyleTag({ content: item.source });
    if (item.type === 'chunk' && item.isEntry) await page.addScriptTag({ content: item.code, type: 'module' });
  }
  const click = name => page.getByRole('button', { name, exact: true }).click();
  const status = text => page.getByRole('status').filter({ hasText: text }).waitFor();
  const locate = async name => {
    const input = page.getByLabel('关系图搜索');
    await input.fill(name);
    await input.press('Enter');
  };
  await status('已读取 99/217 张表 · 失败 1');
  assert.equal(await page.evaluate(() => window.calls.length), 100);
  await click('重试失败项');
  await status('已读取 100/217 张表 · 失败 0');
  await locate('two.same');
  await status('已读取 101/217 张表 · 失败 0 · 外键列映射 1');
  await click('打开表数据 two.same');
  assert.equal(await page.evaluate(() => window.opened.schema), 'two');
  await click('读取剩余 116 张');
  await status('已读取 217/217 张表');
  assert.ok(await page.locator('[data-er-card]').count() < 30);
  await locate('field99');
  await page.getByText('field99', { exact: true }).waitFor();
  await click('Mermaid');
  assert.match(await page.evaluate(() => window.mermaid), /T217 \|\|\.\.o\{ T1/);
  await click('导出 SVG');
  await page.waitForFunction(() => window.svg);
  const svg = await page.evaluate(() => {
    const doc = new DOMParser().parseFromString(window.svg, 'image/svg+xml');
    return { cards: doc.querySelectorAll('g').length, invalid: !!doc.querySelector('parsererror') };
  });
  assert.deepEqual(svg, { cards: 217, invalid: false });
  await page.evaluate(() => { document.documentElement.dataset.cbTheme = 'dark'; });
  await page.setViewportSize({ width: 480, height: 540 });
  await page.getByLabel('关系图 Schema').selectOption('two');
  await status('已读取 1/1 张表');
  await page.getByText('two.same', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.deepEqual(errors, []);
  console.log('ER renderer passed with 217 tables, virtualized cards and columns, retry, navigation, scope and full exports.');
} finally { await browser.close(); }

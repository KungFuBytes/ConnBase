// Exercise the actual table button and Binlog renderer offline. No credentials or live MySQL.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { build } from 'vite';
import { chromium } from 'playwright';

const entry = resolve('tests/syntheticBinlogView.tsx');
const bundle = await build({
  logLevel: 'error', build: { write: false, rollupOptions: { input: entry } },
  plugins: [{
    name: 'synthetic-table-binlog',
    resolveId(id) { if (id === entry) return entry; },
    load(id) {
      if (id === entry) return `
        import { createRoot } from 'react-dom/client';
        import '../src/renderer/index.css';
        import { ObjectTree } from '../src/renderer/components/layout/ObjectTree';
        import { BinlogTab } from '../src/renderer/components/tools/BinlogTab';
        import { useAppStore } from '../src/renderer/store/useAppStore';
        if (!crypto.randomUUID) crypto.randomUUID = () => 'synthetic-request';
        const driver = { kind: 'connector', id: 'drivers.mysql', source: 'local', driver: 'mysql',
          available: true, profile: { kind: 'sql', capabilities: ['mysql.binlog.read'] } };
        const tool = { kind: 'tool', runtime: 'quickjs', id: 'tools.binlog', name: 'Binlog', enabled: true,
          available: true, targets: ['mysql'], capabilities: ['mysql.binlog.read'], version: '2.0.1' };
        const connections = ['one','two'].map(id => ({ id, name: id, type: 'mysql',
          env: 'dev', connectorSource: 'local', connectorId: driver.id }));
        window.checks = [];
        let denied = true;
        const group = { database: 'orders', table: 'items', count: 1, operation: 'UPDATE',
          sourcePosition: 10, firstPosition: 20, lastPosition: 20 };
        window.nexusApi = {
          tools: {
            onBinlogProgress: () => () => {},
            checkBinlog: async connectionId => {
              window.checks.push(connectionId);
              if (denied) {
                denied = false;
                return { ok: false, stage: 'access', reason: '当前账号无权读取日志事件', hint: '请核对日志权限' };
              }
              return { ok: true, files: [{ name: 'mysql-bin.000001', size: 100 }] };
            },
            scanBinlog: async request => ({
              ...request, status: 'complete', coveredUntil: 100, scanned: 5, matched: 3,
              groups: [group, { ...group, table: 'items_archive' }, { ...group, database: 'other' }],
              counts: { INSERT: 0, UPDATE: 3, DELETE: 0 },
            }),
            exportBinlogReport: async report => { window.exported = report; return true; },
          },
          plugins: { run: async ({binlog}) => {
            window.read = binlog;
            const event = { position: 20, endPosition: 40, serverId: 4, database: 'orders', table: 'items',
              operation: 'UPDATE', eventType: 'Update_rows', info: 'synthetic event' };
            return { result: { type: 'text', text: 'script output' },
              page: { events: [event, { ...event, database:'other', position: 40, info: 'other event' }], nextPosition: null } };
          }},
          connections: { disconnect: async () => {} },
        };
        useAppStore.setState({
          connections, plugins: [driver, tool], recordHistory: async () => {},
          localTools: [{ ...tool, script: 'mysql-binlog', scriptHash: 'synthetic', filter: {} }],
          sqlTrees: { one: { databases: [{ name:'orders', tables: [{ name:'items', type:'table' }] }] } },
          statuses: Object.fromEntries(connections.map(c => [c.id, { status: 'connected' }])),
        });
        function View() {
          const state = useAppStore();
          const tab = state.tabs.find(t => t.id === state.activeTabId);
          return <>
            <ObjectTree connection={connections[0]} filter="" />
            {tab && <><button onClick={() => state.disconnect(tab.connectionId)}>断开当前连接</button>
              <BinlogTab key={tab.id} tab={tab} /></>}
          </>;
        }
        createRoot(document.getElementById('root')).render(<View/>);
      `;
    },
  }],
});
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ offline: true });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.setContent('<div id="root"></div>');
  for (const item of bundle.output) {
    if (item.fileName.endsWith('.css')) await page.addStyleTag({ content: item.source });
    if (item.type === 'chunk' && item.isEntry) await page.addScriptTag({ content: item.code, type: 'module' });
  }
  const click = name => page.getByRole('button', { name, exact: true }).click();
  await page.getByText('items', { exact: true }).first().hover();
  await click('查看 Binlog orders.items');
  await page.getByRole('alert').filter({ hasText: '无权读取' }).waitFor();
  await click('重新检测');
  await click('开始扫描');
  await page.getByText(/扫描 5 个事件，匹配 1 个/).waitFor();
  await click('导出脱敏摘要');
  assert.equal(await page.evaluate(() => window.exported.groups.length), 1);
  await click('查看首条');
  await click('读取事件');
  await page.getByText('事件详情', { exact: true }).waitFor();
  assert.match(await page.locator('.bl-results aside').innerText(), /20 → 40/);
  assert.equal(await page.evaluate(() => window.read.connectionId), 'one');
  assert.equal(await page.evaluate(() => window.read.position), 10);
  assert.doesNotMatch(await page.locator('.bl-results').innerText(), /other event/);
  await page.getByLabel('切换 MySQL 连接').selectOption('two');
  await page.getByText('检测通过').waitFor();
  assert.doesNotMatch(await page.locator('.bl-reader').innerText(), /orders\.items|synthetic event/);
  assert.deepEqual(await page.evaluate(() => window.checks), ['one', 'one', 'one', 'two']);
  await click('断开当前连接');
  await page.getByText('连接后自动检测 Binlog').waitFor();
  assert.deepEqual(errors, []);
  console.log('Table Binlog entry, permission retry, exact report and export, first event, session switch and disconnect passed.');
} finally { await browser.close(); }

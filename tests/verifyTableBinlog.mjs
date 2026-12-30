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
        import { ObjectTree } from '../plugins/workbenches/data/src/renderer/components/layout/ObjectTree';
        import { BinlogTab } from '../plugins/workbenches/data/src/renderer/components/tools/BinlogTab';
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
          confirmedEvents: 0, pendingEvents: 1, pendingFrom: 5,
          sourcePosition: 10, firstPosition: 20, lastPosition: 20 };
        window.nexusApi = {
          tools: {
            openLocalBinlog: async id => {
              if (!/^[A-Za-z0-9-]+$/.test(id)) throw Error('Unexpected request id');
              if (window.picked) throw Error('CRC32 校验失败');
              window.picked = true;
              const row = {
                transaction:0,
                database:'orders', table:'items', position:330, endPosition:390, operation:'UPDATE',
                timestamp:1700000000, serverId:7, xid:'123', columns:[{type:'INT'}, {type:'VARCHAR'}, {type:'TEXT'}],
                before:['1',undefined,null], after:[undefined,'""','local-only-marker' + 'x'.repeat(1000)],
              };
              return window.localData = {
                token:'opaque', firstRow:0, totalRows:28,
                transactions:[{start:100,end:400,rows:27,firstRow:0,rowEvents:2,counts:{INSERT:1,UPDATE:26,DELETE:0}},
                  {start:401,end:490,rows:1,firstRow:27,rowEvents:1,counts:{INSERT:0,UPDATE:0,DELETE:1}}],
                file:'sample.000001', size:512, version:'8.4.0', events:8, rowEvents:2, otherQueries:0, missing:52,
                rows: [...Array.from({length:26}, (_,i) => ({...row,ordinal:i+1})),
                  {...row, database:'other', operation:'INSERT',position:390,ordinal:1}],
              };
            },
            cancelLocalBinlog: async () => {},
            closeLocalBinlog: async token => { window.closedToken = token; },
            pageLocalBinlog: async (id, token, firstRow) => {
              if (token !== 'opaque') throw Error('Unexpected source');
              if (firstRow === 0) return window.localData;
              if (firstRow !== 27) throw Error('Unexpected offset');
              return {...window.localData, firstRow, rows:[{
                ...window.localData.rows[0], transaction:1, position:430, endPosition:460, operation:'DELETE', ordinal:1,
              }]};
            },
            exportLocalBinlog: async token => { window.summaryToken = token; return true; },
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
  await click('本地行预览');
  const viewer = page.getByRole('dialog', {name:'本地 Binlog 行预览'});
  await viewer.getByRole('button',{name:'选择日志文件'}).waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.innerText), '选择日志文件');
  await page.keyboard.press('Enter');
  await viewer.getByText('1–25 / 26 行').waitFor();
  const values = viewer.getByRole('table',{name:'行镜像'});
  assert.match(await values.innerText(), /未记录/);
  assert.match(await values.innerText(), /NULL/);
  assert.match(await values.innerText(), /""/);
  assert.match(await values.innerText(), /local-only-marker/);
  await viewer.getByRole('button',{name:'下一页'}).click();
  await viewer.getByText('26–26 / 26 行').waitFor();
  await viewer.getByText(/全文件 2 个已提交事务/).click();
  await viewer.getByLabel('事务最少变更行数').fill('10');
  assert.equal(await viewer.getByRole('button',{name:'定位首行'}).count(),1);
  await viewer.getByLabel('事务最少变更行数').fill('');
  await viewer.getByRole('button',{name:'定位首行'}).last().click();
  await viewer.getByText('DELETE · orders.items').waitFor();
  await viewer.getByText(/事务 #2 · 位置/).waitFor();
  await click('导出全文件脱敏事务摘要');
  await viewer.getByText(/已导出全文件事务/).waitFor();
  assert.equal(await page.evaluate(() => window.summaryToken),'opaque');
  await click('返回上一段');
  await viewer.getByText('UPDATE · orders.items').waitFor();
  await viewer.getByText(/全文件 2 个已提交事务/).click();
  await viewer.getByRole('checkbox').check();
  await page.setViewportSize({width:380,height:620});
  await page.evaluate(() => document.documentElement.dataset.cbTheme='dark');
  assert.equal(await viewer.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth), true);
  await viewer.getByLabel('本地变更类型').selectOption('INSERT');
  await viewer.getByText(/没有匹配的行/).waitFor();
  await viewer.getByRole('checkbox').uncheck();
  await viewer.getByText('INSERT · other.items').waitFor();
  await viewer.getByLabel('筛选本地行').fill('123');
  await click('另选文件');
  await viewer.getByRole('alert').filter({hasText:'CRC32 校验失败'}).waitFor();
  assert.match(await values.innerText(), /local-only-marker/);
  await page.keyboard.press('Escape');
  await viewer.waitFor({state:'detached'});
  assert.equal(await page.evaluate(() => window.closedToken),'opaque');
  assert.doesNotMatch(await page.locator('body').innerText(), /local-only-marker/);
  assert.equal(await page.evaluate(() => window.read), undefined);
  await page.setViewportSize({width:1280,height:720});
  await page.evaluate(() => document.documentElement.dataset.cbTheme='light');
  await click('重新检测');
  await click('开始扫描');
  await page.getByText(/扫描 5 个事件，匹配 1 个/).waitFor();
  await page.getByText(/起点 5 的事务有 1 个事件未见完整提交标志/).waitFor();
  await click('导出脱敏摘要');
  assert.equal(await page.evaluate(() => window.exported.groups.length), 1);
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify(window.exported)), /local-only-marker|sample\.000001/);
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

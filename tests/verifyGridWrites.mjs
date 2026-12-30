// Real Chromium dialogs, host checks and two isolated SQLite databases. Only Electron IPC is simulated.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build as bundle } from 'esbuild';
import { chromium } from 'playwright';
import { build } from 'vite';

const root = await mkdtemp(join(tmpdir(), 'connbase-grid-writes-'));
let browser, source, target;
try {
  const main = join(root, 'main.cjs');
  await bundle({
    stdin: { resolveDir: process.cwd(), contents: `
      export { applyGridMutations, getGridData } from './src/main/ipc/tableGrid';
      export { IoJobs } from './src/main/io/jobs';
      export { TableTransfers } from './src/main/io/transfer';
      export { SqliteAdapter } from './plugins/connectors/sqlite/adapter';
    ` },
    bundle: true, platform: 'node', outfile: main, loader: { '.wasm': 'dataurl' },
  });
  const { applyGridMutations, getGridData, IoJobs, TableTransfers, SqliteAdapter } = createRequire(import.meta.url)(main);
  source = new SqliteAdapter({ filePath: ':memory:' });
  target = new SqliteAdapter({ filePath: ':memory:' });
  await source.connect();
  await target.connect();
  const sessions = {
    a:{config:{id:'a',name:'测试来源',env:'prod',type:'sqlite',updatedAt:'1'},adapter:source},
    b:{config:{id:'b',name:'测试目标',env:'dev',type:'sqlite',updatedAt:'1'},adapter:target},
  };
  const registry = { getSession:id=>sessions[id], getSqlAdapter:id=>sessions[id].adapter };
  const sql = async (db, query) => {
    const result = await db.executeQuery(query);
    assert.ok(!result.hasError, result.results.find(r=>r.error)?.error);
    return result.results.at(-1).rows;
  };
  const schema = '(tenant TEXT, id INTEGER, status TEXT NOT NULL, note TEXT, PRIMARY KEY(tenant,id))';
  await sql(source, 'CREATE TABLE orders ' + schema);
  await sql(target, 'CREATE TABLE archive ' + schema);
  const entries = Array.from({length:540}, (_,i) =>
    "('" + (i<270?'A':'B') + "'," + i%270 + ",'" + (i%25?'draft':'done') + "',NULL)");
  await sql(source, 'INSERT INTO orders VALUES ' + entries.join(','));

  const entry = resolve('tests/gridWritesHarness.tsx');
  const { output: assets } = await build({
    logLevel: 'error', build: { write: false, rollupOptions: { input: entry } },
    plugins: [{
      name: 'grid-writes-test',
      resolveId: id => id === entry ? id : undefined,
      load: id => id !== entry ? undefined : `
        import { createRoot } from 'react-dom/client';
        import '../src/renderer/index.css';
        import { TableDataTab } from '../plugins/workbenches/data/src/renderer/components/workbench/TableDataTab';
        import { useAppStore } from '../src/renderer/store/useAppStore';
        const handlers = new Set();
        window.notifyProgress = event => handlers.forEach(handler=>handler(event));
        window.nexusApi = {
          sql: { getTableData: window.gridRead, applyMutations: window.gridApply,
            getTableStructure: window.readStructure, getSchemaTree: window.readTree },
          io: { transferData: window.transfer, cancelJob: window.cancel,
            onProgress: handler => { handlers.add(handler); return () => handlers.delete(handler); } },
        };
        const tab = { id:'tab',connectionId:'a',database:'memory',dbType:'sqlite',table:'orders',kind:'sql-table' };
        const root = createRoot(document.getElementById('root'));
        window.mountGrid = (connections, tree) => {
          useAppStore.setState({ connections, statuses:{ a:{status:'connected'}, b:{status:'connected'} },
            tabs:[tab],activeTabId:'tab',sqlTrees:{b:tree} });
          root.render(<TableDataTab tab={tab}/>);
        };
        window.closeGrid = () => root.unmount();
      `,
    }],
  });
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport:{ width:960, height:640 } });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const jobs = new IoJobs();
  const transfers = new TableTransfers(registry);
  const owner = Object.assign(new EventEmitter(), { isDestroyed: () => false,
    send: (_channel,event) => { void page.evaluate(e => window.notifyProgress(e), event); },
  });
  const writes = [];
  let injectConflict = false;
  let unmountDuringReview = false;
  await page.exposeFunction('gridRead', async req => {
    assert.equal(req.connectionId,'a');
    const result = await getGridData(registry,req);
    if (unmountDuringReview) {
      unmountDuringReview = false;
      await page.evaluate(() => window.closeGrid());
    }
    return result;
  });
  await page.exposeFunction('gridApply', async req => {
    writes.push(req);
    if (injectConflict) {
      injectConflict = false;
      await sql(source, "UPDATE orders SET status='external' WHERE tenant='A' AND id=124");
    }
    return applyGridMutations(registry,req);
  });
  await page.exposeFunction('readTree', id => registry.getSqlAdapter(id).getSchemaTree());
  await page.exposeFunction('readStructure', (id,...args) => registry.getSqlAdapter(id).getTableStructure(...args));
  await page.exposeFunction('cancel', id => jobs.cancel(owner,id));
  await page.exposeFunction('transfer', async req => {
    try { return await jobs.run(owner,req.requestId,job => transfers.run(owner,req,job)); }
    catch (error) { return {success:false,error:error.message}; }
  });
  await page.route('http://localhost/', route => route.fulfill({contentType:'text/html',
    body:'<!doctype html><html lang="zh-CN"><body><div id="root"></div></body></html>'}));
  await page.goto('http://localhost/');
  await page.addStyleTag({content:assets.find(a=>a.type==='asset' && a.fileName.endsWith('.css')).source});
  await page.addScriptTag({type:'module',content:assets.find(a=>a.isEntry).code});
  await page.waitForFunction(() => !!window.mountGrid);
  await page.evaluate(args => window.mountGrid(...args), [Object.values(sessions).map(s=>s.config),await target.getSchemaTree()]);

  const button = name => page.getByRole('button',{name,exact:true});
  const click = name => button(name).click();
  const field = name => page.getByLabel(name,{exact:true});
  const dialog = page.getByRole('dialog');
  const filter = async where => { await field('WHERE').fill(where); await click('筛选'); };
  const confirm = async () => {
    await field('确认表名').fill('orders');
    await click('确认修改 120 行');
  };
  await page.getByText('共 540 行',{exact:true}).waitFor();
  assert.equal(await button('按条件批改').count(),0);
  await filter('id >= 0');
  await click('按条件批改');
  await dialog.getByText(/超过单次上限 500 行/).waitFor();
  assert.ok(await button('预览批改').isDisabled());
  await click('取消');
  await filter("tenant='A' AND id < 125");
  await page.getByText('共 125 行',{exact:true}).waitFor();
  await field('选择第 1 行').check();
  assert.ok(await button('按条件批改').isDisabled());
  await field('选择第 1 行').uncheck();
  await page.getByRole('cell',{name:'draft',exact:true}).first().dblclick();
  await field('编辑 status').fill('pending');
  await field('编辑 status').press('Enter');
  assert.ok(await button('按条件批改').isDisabled());
  await click('撤销');
  await click('按条件批改');
  assert.ok(await field('修改列').evaluate(el=>el===document.activeElement));
  assert.deepEqual(await field('修改列').locator('option').evaluateAll(options=>options.map(o=>o.value)),['','status','note']);
  await field('修改列').selectOption('note');
  await field('统一新值').fill('不应写入');
  await field('修改列').selectOption('status');
  assert.equal(await field('统一新值').inputValue(),'');
  assert.ok(await field('新值类型').locator('option[value="null"]').isDisabled());
  await field('统一新值').fill('done');
  await click('预览批改');
  await dialog.getByText(/拟修改 120 行，跳过 5 行/).waitFor();
  assert.equal(writes.length,0);
  await field('确认表名').fill('order');
  assert.ok(await button('确认修改 120 行').isDisabled());
  await page.setViewportSize({width:390,height:490});
  await page.evaluate(() => { document.documentElement.dataset.cbTheme='dark'; });
  await click('下一组');
  await dialog.getByText(/21–40/).waitFor();
  assert.ok(await dialog.evaluate(d=>d.scrollWidth<=d.clientWidth));
  await sql(source, "UPDATE orders SET status='changed' WHERE tenant='A' AND id=124");
  await confirm();
  await dialog.getByText(/原值已变化/).waitFor();
  assert.equal(writes.length,0);
  assert.equal(await field('统一新值').inputValue(),'done');
  await click('预览批改');
  injectConflict = true;
  await confirm();
  await dialog.getByRole('alert').filter({hasText:/冲突/}).waitFor();
  assert.equal(writes.length,1);
  assert.equal(writes[0].mutations.length,120);
  assert.equal(writes[0].whereClause,undefined);
  const before = await sql(source,"SELECT * FROM orders WHERE tenant='A' AND id<125");
  assert.equal(before.filter(r=>r.status==='done').length,5);
  assert.equal(before.filter(r=>r.status==='external').length,1);
  await click('预览批改');
  await confirm();
  await dialog.waitFor({state:'hidden'});
  const after = await sql(source,"SELECT * FROM orders WHERE tenant='A' AND id<125 ORDER BY id");
  assert.equal(after.length,125);
  assert.ok(after.every(r=>r.status==='done' && r.note===null));
  assert.deepEqual(await sql(source,"SELECT status FROM orders WHERE tenant='B' AND id=1"),[{status:'draft'}]);

  await page.setViewportSize({width:900,height:650});
  const transfer = async () => {
    await click('跨库传输');
    await field('目标连接').selectOption('b');
    await field('目标库').selectOption('memory');
    await field('目标表').selectOption('archive');
    await click('预览传输');
    await field('确认向目标表追加').check();
    await click('确认追加 125 行');
  };
  await transfer();
  await dialog.getByText(/已追加 125 行/).waitFor();
  await click('返回表格');
  await transfer();
  await dialog.getByRole('alert').filter({hasText:/冲突/}).waitFor();
  await click('取消');
  assert.deepEqual(await sql(target,'SELECT * FROM archive ORDER BY id'),after);
  await click('按条件批改');
  await field('修改列').selectOption('status');
  await field('统一新值').fill('draft');
  await click('预览批改');
  await field('确认表名').fill('orders');
  unmountDuringReview = true;
  await click('确认修改 125 行');
  await dialog.waitFor({state:'hidden'});
  await page.waitForFunction(() => !document.querySelector('#root > *'));
  assert.equal(writes.length,2);
  assert.deepEqual(await sql(source,"SELECT * FROM orders WHERE tenant='A' AND id<125 ORDER BY id"),after);
  assert.deepEqual(errors,[]);
  console.log('PASS — SQLite conditional edit, 125 rows across pages, production confirmation, conflicts, rollback, transfer and unmount');
} finally {
  await browser?.close();
  await source?.disconnect();
  await target?.disconnect();
  await rm(root,{recursive:true,force:true});
}

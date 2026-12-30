// Chromium and real local QuickJS workers. Only the desktop bridge and native confirmation are simulated.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build as bundle } from 'esbuild';
import { chromium } from 'playwright';
import { build } from 'vite';

const dir = await mkdtemp(join(tmpdir(), 'connbase-snapshot-'));
let browser, db;
try {
  const main = join(dir, 'main.cjs');
  const worker = join(dir, 'sandbox.cjs');
  await bundle({ entryPoints: ['src/main/plugins/sandbox.ts'], outfile: worker, bundle: true, platform: 'node' });
  await bundle({
    stdin: { resolveDir: process.cwd(), contents: `
      export { getGridData } from './src/main/ipc/tableGrid';
      export { QueryEdits } from './src/main/ipc/queryEdits';
      export { SqliteAdapter } from './plugins/connectors/sqlite/adapter';
      export { SnapshotSources } from './src/main/plugins/snapshotSources';
      export { PluginSnapshots } from './src/main/plugins/pluginSnapshots';
      export { ScriptHost } from './src/main/plugins/scriptHost';
      export { LocalToolStore } from './src/main/tools/localTools';
      export { buildToolPackage } from './src/main/tools/buildPackage';
      export { extensionBase, textProfile } from './tests/fixtures/toolPackage';
    ` },
    bundle: true, platform: 'node', outfile: main, loader: { '.wasm': 'dataurl' }, external: ['electron'],
  });
  const { getGridData, QueryEdits, SqliteAdapter, SnapshotSources, PluginSnapshots, ScriptHost,
    LocalToolStore, buildToolPackage, extensionBase, textProfile } = createRequire(import.meta.url)(main);
  db = new SqliteAdapter({ filePath: ':memory:' });
  await db.connect();
  const config = { id: 'a', name: '隔离连接', type: 'sqlite', env: 'dev', updatedAt: '1' };
  const session = { config, adapter: db };
  const registry = { getSession: () => session, getSqlAdapter: () => db };
  const setup = await db.executeQuery(`
    CREATE TABLE orders (id INTEGER PRIMARY KEY, title TEXT, password TEXT DEFAULT 'internal-default');
    INSERT INTO orders VALUES (1, 'first', 'private-1'), (2, 'second', 'private-2');`);
  assert.equal(setup.hasError, false);
  const tools = new LocalToolStore(join(dir, 'plugins'));
  const install = async (id, name, author, code) => {
    const manifest = { ...extensionBase, ...textProfile, kind: 'tool', id, name, author };
    const file = join(dir, id + '.cbp');
    await writeFile(file, buildToolPackage(Buffer.from(JSON.stringify(manifest)), Buffer.from(code)));
    tools.install((await tools.preview(file)).token);
  };
  await install('demo.echo', '回显', '示例作者甲', `export function run(input) {
    if (Object.keys(input).join() !== 'text' || typeof require !== 'undefined' ||
        typeof fetch !== 'undefined' || typeof process !== 'undefined') throw Error('isolation');
    return { type:'text', text:input.text };
  }`);
  await install('demo.count', '结构统计', '示例作者乙', `export function run({text}) {
    const data = JSON.parse(text);
    if (data.kind !== 'schema' || data.rows) throw Error('rows');
    return { type:'text', text:'主键列数 ' + data.columns.filter(c => c.primaryKey).length };
  }`);
  const scripts = new ScriptHost(registry, tools, worker);
  const sources = new SnapshotSources(registry, () => false);
  const confirmations = [];
  let allow = true;
  const snapshots = new PluginSnapshots(sources, scripts, () => tools.list(), t => tools.extensionFiles(t),
    () => session, async message => { confirmations.push(message); return allow; });

  const entry = resolve('tests/pluginSnapshotHarness.tsx');
  const { output } = await build({ logLevel: 'error', build: { write: false, rollupOptions: { input: entry } },
    plugins: [{ name: 'snapshot-test', resolveId: id => id === entry ? id : undefined,
      load: id => id !== entry ? undefined : `
        import { createRoot } from 'react-dom/client';
        import '../src/renderer/index.css';
        import { TableDataTab } from '../plugins/workbenches/data/src/renderer/components/workbench/TableDataTab';
        import { QueryResults } from '../plugins/workbenches/data/src/renderer/components/workbench/QueryResults';
        import { useAppStore } from '../src/renderer/store/useAppStore';
        window.nexusApi = {
          sql:{ getTableData:window.readPage, prepareQueryEdit:window.editPreview, applyQueryEdit:window.editResult },
          plugins:{ previewSnapshot:window.preview, runSnapshot:window.runTool, revokeSnapshot:window.revoke },
        };
        const root = createRoot(document.getElementById('root'));
        const tab = { id:'tab',connectionId:'a',database:'memory',dbType:'sqlite',table:'orders',kind:'sql-table' };
        window.mount = (config, tools, data) => {
          useAppStore.setState({ connections:[config],statuses:{a:{status:'connected'}},tabs:[tab],activeTabId:'tab',localTools:tools });
          root.render(data ? <QueryResults key={data.snapshotSource} data={data} dialect="sqlite" connectionId="a" database="memory" plan={false}/>
            : <TableDataTab tab={tab}/>);
        };
      `,
    }],
  });
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 940, height: 660 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  const reviews = [];
  const approvals = [];
  const edits = new QueryEdits(registry, sources, async (_id, target) => { approvals.push(target); return false; });
  await page.exposeFunction('editPreview',(id,row)=>edits.prepare(id,row));
  await page.exposeFunction('editResult',req=>edits.apply(req,()=>{}));
  await page.exposeFunction('readPage', async req => sources.grid(req, await getGridData(registry, req)));
  await page.exposeFunction('preview', req => {
    assert.doesNotMatch(JSON.stringify(req), /private-|first|second|password/);
    const preview = snapshots.preview(req);
    reviews.push(preview);
    return preview;
  });
  await page.exposeFunction('runTool', token => snapshots.run(token));
  await page.exposeFunction('revoke', token => snapshots.revoke(token));
  await page.route('http://localhost/', route => route.fulfill({ contentType: 'text/html',
    body: '<!doctype html><html lang="zh-CN"><body><div id="root"></div></body></html>' }));
  await page.goto('http://localhost/');
  await page.addStyleTag({ content: output.find(a => a.type === 'asset' && a.fileName.endsWith('.css')).source });
  await page.addScriptTag({ type: 'module', content: output.find(a => a.isEntry).code });
  await page.waitForFunction(() => !!window.mount);
  const mount = data => page.evaluate(args => window.mount(...args), [config, tools.list(), data]);
  const text='SELECT * FROM orders ORDER BY id';
  const proof=await edits.capture('a',text,'memory');
  const query = sources.query(session, 'memory', await db.executeQuery(text),undefined,proof);
  await mount(query.results[0]);
  const button = name => page.getByRole('button', { name, exact: true });
  const click = name => button(name).click();
  const field = name => page.getByLabel(name, { exact: true });
  const dialog = page.getByRole('dialog');
  const review = async () => {
    await click('预览快照');
    await field('快照完整内容').waitFor();
    const text = await field('快照完整内容').textContent();
    assert.equal(text, reviews.at(-1).text);
    assert.doesNotMatch(text, /private-|internal-default|orders|SELECT/);
    assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth));
    return JSON.parse(text);
  };
  await field('选择第 2 行').check();
  await click('工具快照');
  await field('接收工具').selectOption('demo.echo');
  assert.ok(await button('预览快照').isDisabled());
  await field('title').check();
  await field('password').check();
  assert.deepEqual((await review()).rows, [['***', '***']]);
  const old = reviews.at(-1).token;
  await click('返回修改');
  await field('title 脱敏规则').selectOption('plain');
  assert.deepEqual(await review(), { kind: 'rows', columns: ['c1', 'c2'], rows: [['second', '***']] });
  await assert.rejects(snapshots.run(old));
  assert.equal(confirmations.length, 0);
  await click('确认本次授权');
  await dialog.locator('.qs-output').waitFor();
  assert.equal(await dialog.locator('.qs-output').textContent(), reviews.at(-1).text);
  await click('完成');
  assert.equal(confirmations.length, 1);
  await assert.rejects(snapshots.run(reviews.at(-1).token));

  await mount(null);
  await field('选择第 1 行').check();
  await click('工具快照');
  await field('接收工具').selectOption('demo.echo');
  await field('title').check();
  await field('title 脱敏规则').selectOption('plain');
  await field('包含原列名').check();
  assert.deepEqual(await review(), { kind: 'rows', columns: ['title'], rows: [['first']] });
  allow = false;
  await click('确认本次授权');
  await dialog.getByText(/已取消本次授权/).waitFor();
  await assert.rejects(snapshots.run(reviews.at(-1).token));
  await click('取消');
  allow = true;
  await field('选择第 1 行').uncheck();
  await page.setViewportSize({ width: 390, height: 530 });
  await page.evaluate(() => document.documentElement.setAttribute('data-cb-theme', 'dark'));
  await click('工具快照');
  await field('接收工具').selectOption('demo.count');
  await field('id').check();
  await field('password').check();
  await field('id 脱敏规则').selectOption('plain');
  const schema = await review();
  assert.equal(schema.kind, 'schema');
  assert.deepEqual(schema.columns.map(c => c.name), ['id', 'c2']);
  assert.equal(schema.rows, undefined);
  await click('确认本次授权');
  await dialog.getByText('主键列数 1').waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(confirmations.length, 3);
  assert.doesNotMatch(confirmations.join(''), /private-|internal-default|first|second/);
  await mount(query.results[0]);
  await click('id');
  await click('id ↑');
  await field('选择第 2 行').check();
  await click('编辑此行');
  await field('title').fill('edited');
  await page.keyboard.press('Escape');
  await click('保留输入');
  assert.equal(await field('title').inputValue(),'edited');
  await click('核对变更');
  await dialog.getByText(/主键.*id = 2/).waitFor();
  assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth));
  await click('提交 1 行');
  await page.getByText(/已提交 1 行/).waitFor();
  assert.deepEqual((await db.executeQuery('SELECT title FROM orders ORDER BY id')).results[0].rows,
    [{title:'first'},{title:'edited'}]);
  console.log('PASS — descending result, PK row, discard guard, narrow dark review and actual SQLite readback.');

  // A separate table named like the alias has the same key and original value.
  // A mistaken update could succeed there too, so check both destinations.
  assert.equal((await db.executeQuery(`
    CREATE TABLE p (id INTEGER PRIMARY KEY, title TEXT);
    INSERT INTO p VALUES (1, 'first');`)).hasError, false);
  const editResult = async sql => {
    const origin = await edits.capture('a', sql, 'memory');
    const response = await db.executeQuery(sql);
    assert.equal(response.hasError, false);
    assert.equal(response.results[0].sql, sql);
    const [result] = sources.query(session, 'memory', response, undefined, origin).results;
    assert.equal(result.rows.length, 1);
    await mount(result);
    await page.getByText(/已提交 1 行/).waitFor({ state: 'hidden' });
    await field('选择第 1 行').check();
    await click('编辑此行');
  };
  for (const [alias, before, after] of [['AS p', 'first', 'explicit'], ['p', 'explicit', 'implicit']]) {
    await editResult('SELECT p.id, p.title FROM orders ' + alias + ' WHERE p.id = 1');
    await dialog.getByText('隔离连接 / memory / orders', { exact: true }).waitFor();
    assert.equal(await field('title').inputValue(), before);
    await field('title').fill(after);
    await click('核对变更');
    await dialog.getByText('隔离连接 / memory / orders', { exact: true }).waitFor();
    await dialog.getByText(/主键.*id = 1/).waitFor();
    await click('提交 1 行');
    await page.getByText(/已提交 1 行/).waitFor();
    assert.equal(approvals.at(-1).table, 'orders');
    assert.deepEqual((await db.executeQuery('SELECT title FROM orders ORDER BY id')).results[0].rows,
      [{ title: after }, { title: 'edited' }]);
    assert.deepEqual((await db.executeQuery('SELECT title FROM p')).results[0].rows, [{ title: 'first' }]);
  }
  // The projected label is also a real column. It must never be offered as an edit target.
  await editResult('SELECT p.id, p.title AS password FROM orders AS p WHERE p.id = 1');
  await page.getByRole('dialog', { name: '结果只读' }).waitFor();
  assert.equal(await button('核对变更').count(), 0);
  assert.equal(await button('提交 1 行').count(), 0);
  await click('取消');
  assert.deepEqual(approvals.map(item => item.table), ['orders', 'orders', 'orders']);
  assert.deepEqual((await db.executeQuery('SELECT password FROM orders ORDER BY id')).results[0].rows,
    [{ password: 'private-1' }, { password: 'private-2' }]);
  console.log('PASS — explicit and implicit aliases target the base table, column aliases stay read-only.');
  assert.deepEqual(errors, []);
  console.log('Snapshot UI passed: selected result, table row, masked schema, two authors, cancellation and one-use confirmation.');
} finally {
  await browser?.close();
  await db?.disconnect();
  await rm(dir, { recursive: true, force: true });
}

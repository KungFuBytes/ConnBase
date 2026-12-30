// Exercise the actual comparison UI and store with in-memory records and an offline Chromium bridge.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { build } from 'vite';
import { chromium } from 'playwright';

const entry = resolve('tests/syntheticSelectedSync.tsx');
const bundle = await build({
  logLevel: 'error', build: { write: false, rollupOptions: { input: entry } },
  plugins: [{
    name: 'synthetic-selected-sync',
    resolveId(id) { if (id === entry) return entry; },
    load(id) {
      if (id === entry) return `
        import { createRoot } from 'react-dom/client';
        import '../src/renderer/index.css';
        import { LargeComparisonDialog } from '../plugins/workbenches/data/src/renderer/components/workbench/LargeComparisonDialog';
        import { useAppStore } from '../src/renderer/store/useAppStore';
        import { comparisonPageSize } from '../src/shared/types/rowComparison';
        const make = (connectionId, table) => ({ connectionId, connectionName: connectionId, database: 'db',
          schema: 'public', table, dialect: 'postgresql' });
        const left = make('one', 'source'), right = make('two', 'target');
        const tree = { databases: [{ name: 'db', schemas: [{ name: 'public', tables: [{ name: 'target', type: 'table' }] }] }] };
        useAppStore.setState({
          connections: ['one','two'].map(id => ({ id, type: 'postgresql', env: 'dev', name: id, updatedAt: 'v1' })),
          statuses: { one: { status: 'connected' }, two: { status: 'connected' } },
          sqlTrees: { two: tree }, tableStructures: { 'one::cache': {}, 'two::cache': {} },
        });
        const test = window.test = { mode: 'normal', requests: [], canceled: [], refresh: [] };
        test.cache = () => Object.keys(useAppStore.getState().tableStructures);
        test.reconnect = () => useAppStore.setState(s => ({ statuses: { ...s.statuses, two: { status: 'connected' } } }));
        const key = id => ({ tenant: 'A', id });
        const values = id => ({ ...key(id), title: id === 2 ? 'private-'.repeat(400) : 'label-' + id, note: null });
        const edits = [700,701].map(id => ({ key: key(id), status: 'changed',
          different: id === 700 ? ['title','note'] : ['note'],
          left: { ...values(id), title: id === 700 ? 'x'.repeat(1300) : 'label-701' },
          right: { ...values(id), note: 'keep-' + id } }));
        const data = [
          ...Array.from({ length: 501 }, (_, i) => ({ key: key(i+1), status: 'left', different: [], left: values(i+1) })),
          { key: key(800), status: 'right', different: [], right: values(800) }, ...edits,
        ];
        const priced = [
          { key:key(1), status:'left', different:[], left:{ ...key(1),title:18,note:'42' } },
          { key:key(2), status:'left', different:[], left:{ ...key(2),title:null,note:null } },
          { key:key(700), status:'changed', different:['title','note'],
            left:{ ...key(700),title:23,note:'7' }, right:{ ...key(700),title:'0018',note:9 } },
        ];
        const fields = ['title','note'], keys = ['tenant','id'];
        const handle = row => 'r' + row.key.id;
        let report, preview, visibleRows;
        window.nexusApi = {
          sql: { getSchemaTree: async id => { test.refresh.push(id); return tree; } },
          io: {
            onProgress: fn => { test.progress = fn; return () => { test.progress = null; }; },
            cancelJob: async id => { test.canceled.push(id); },
            compareRows: async req => {
              const mode = test.mode;
              test.requests.push(structuredClone(req));
              if (req.action === 'release') return { kind: 'released' };
              if (req.action === 'mapping') {
                const col = (name, type, primaryKey = false) => ({ name, type, primaryKey });
                if (test.temporal) return {kind:'mapping',engine:'postgresql',stamp:'e'.repeat(64),
                  left:[col('id','integer',true),col('event_at','timestamp(3) without time zone'),
                    col('zoned','timestamp(6) with time zone')],
                  right:[col('id','integer',true),col('event_at','timestamp(6) without time zone'),
                    col('zoned','timestamp(6) with time zone')]};
                if (test.convert) return { kind:'mapping',engine:'postgresql',stamp:'c'.repeat(64),
                  left: [col('tenant','TEXT',true),col('id','int',true),col('title','integer'),col('note','text')],
                  right: [col('tenant','TEXT',true),col('id','int',true),col('amount','text'),col('memo','integer')] };
                return { kind: 'mapping', engine:'postgresql', stamp: 'd'.repeat(64),
                  left: [col('tenant','TEXT',true), col('id','int',true), col('title','text'), col('note','text')],
                  right: [col('target_id','INT',true), col('memo','text'), col('title',' TEXT '), col('owner','text',true)] };
              }
              if (req.action === 'fields') return { kind: 'fields', fields };
              if (req.action === 'compare') {
                const ignored = req.ignored, compared = fields.filter(f => !ignored.includes(f));
                const project = record => record && Object.fromEntries([...keys, ...compared].map(k => [k, record[k]]));
                visibleRows = (test.convert ? priced : data).map(r => ({ ...r, left: project(r.left), right: project(r.right),
                  different: r.different.filter(f => compared.includes(f)) }))
                  .filter(r => r.status !== 'changed' || r.different.length);
                report = { kind: 'report', match: { kind: 'primary' }, mapping: req.mapping, token: crypto.randomUUID(), fields: compared, ignored, keys, excluded: [],
                  leftRows: 503, rightRows: 3, counts: { left: 501, right: 1, changed: visibleRows.length - 502, same: 504 - visibleRows.length },
                  sync: { production: test.production || false, disabled: mode === 'disabled' ? '目标连接只读。' : undefined } };
                if (test.convert) Object.assign(report,{leftRows:3,rightRows:1,counts:{left:2,right:0,changed:1,same:0}});
                if (mode === 'legacy') delete report.sync;
                if (mode === 'missing-match') delete report.match;
                if (mode === 'missing-mapping') delete report.mapping;
                if (mode === 'missing-ignored') delete report.ignored;
                if (mode === 'unexpected-ignored') report.ignored = ['id'];
                if (mode === 'included-ignored') report.fields = fields;
                return report;
              }
              if (req.token !== report.token) throw Error('Unexpected report token');
              if (req.action === 'page' || req.action === 'export') {
                const hits = visibleRows.filter(row => (row.status === req.filter || req.filter === 'differences') &&
                  JSON.stringify(row).includes(req.query));
                if (req.action === 'export') return { kind: 'export', format: req.format, rows: hits.length };
                const rows = hits.slice((req.page-1)*comparisonPageSize, req.page*comparisonPageSize);
                const rowIds = rows.map(r => report.sync.disabled || r.status === 'right' ? null : handle(r));
                if (mode === 'bad-page') rowIds.pop();
                return { kind: 'page', page: req.page, matched: hits.length, rows, rowIds };
              }
              if (req.action === 'syncPreview') {
                const rows = req.selected.map(id => {
                  const row = (test.convert ? priced : data).find(r => handle(r) === id);
                  if (!row || row.status === 'right') throw Error('Cannot sync this row');
                  const add = row.status === 'left';
                  const entry = add ? { id, action: 'insert', fields: [...keys, ...report.fields, ...report.ignored],
                    ignoredValues: Object.fromEntries(report.ignored.map(f => [f, row.left[f]])) } :
                    { id, action: 'update', fields: req.fields.filter(f => row.different.includes(f)) };
                  if (test.convert) entry.converted=Object.fromEntries(entry.fields.filter(f=>fields.includes(f)).map(f=>[
                    f,row.left[f]===null?null:f==='title'?String(row.left[f]):Number(row.left[f]),
                  ]));
                  return entry;
                });
                const insert = rows.filter(r => r.action === 'insert').length;
                preview = { kind: 'syncPreview', approval: crypto.randomUUID(), production: report.sync.production,
                  expiresAt: Date.now() + (mode === 'expiry' ? 1500 : 300000), insert, update: rows.length - insert,
                  fields: req.fields, rows };
                if (mode === 'bad-fields') rows[0].fields.pop();
                if (mode === 'bad-id') rows[0].id = 'unknown';
                if (mode === 'bad-env') preview.production = !report.sync.production;
                if (mode === 'missing-values') delete rows[0].ignoredValues;
                if (mode === 'incomplete-values') delete rows[0].ignoredValues.note;
                if (mode === 'extra-values') rows[0].ignoredValues.id = 2;
                if (mode === 'invalid-values') rows[0].ignoredValues.note = undefined;
                if (mode === 'unexpected-converted') rows[0].converted = {};
                if (mode === 'legacy-converted') delete rows[0].converted;
                if (mode === 'mismatched-converted') rows[0].converted.title = 18;
                if (mode === 'ignored-converted') rows[0].converted.memo = rows[0].converted.note;
                if (mode === 'missing-converted') delete rows[0].converted.note;
                if (mode === 'lossy-converted') rows[0].ignoredValues.note = '042';
                if (mode === 'phantom-converted') rows.at(-1).converted.note = 7;
                if (mode === 'slow') await new Promise(resolve => { test.finish = resolve; });
                return preview;
              }
              if (req.action !== 'syncApply' || req.approval !== preview.approval || req.confirmTable !== 'target')
                throw Error('Unexpected apply');
              if (mode === 'drift') return { kind: 'error', message: '所选行原值已变化。' };
              if (mode === 'cancel') {
                await new Promise(resolve => { test.finish = resolve; });
                return { kind: 'canceled' };
              }
              if (mode === 'commit') {
                test.progress({ requestId: req.requestId, phase: 'commit', rows: 2, total: 2 });
                await new Promise(resolve => { test.finish = resolve; });
              }
              return { kind: 'synced', insert: preview.insert, update: preview.update + (mode === 'wrong-count' ? 1 : 0) };
            },
          },
        };
        const root = createRoot(document.getElementById('root'));
        const close = () => root.unmount();
        root.render(<LargeComparisonDialog left={left} right={right} onBack={close} onClose={close}/>);
      `;
    },
  }],
});
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ offline: true, viewport: { width: 1000, height: 650 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('http://localhost/', r => r.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root"></div>' }));
  await page.goto('http://localhost/');
  for (const item of bundle.output) {
    if (item.fileName.endsWith('.css')) await page.addStyleTag({ content: item.source });
    if (item.type === 'chunk' && item.isEntry) await page.addScriptTag({ content: item.code, type: 'module' });
  }
  const dialog = page.getByRole('dialog', { name: '大表全量对比' });
  const button = name => dialog.getByRole('button', { name, exact: true });
  const click = name => button(name).click();
  const field = name => dialog.getByLabel(name, { exact: true });
  const row = id => field('同步 ' + JSON.stringify({ tenant: 'A', id }));
  const mode = value => page.evaluate(name => { test.mode = name; }, value);
  const requests = action => page.evaluate(name => test.requests.filter(r => r.action === name), action);
  const filter = value => field('差异类型').selectOption(value);
  const fits = () => dialog.evaluate(el => [el, el.querySelector('.cbui-dialog-body')].every(n => n.scrollWidth <= n.clientWidth));
  const wait = text => dialog.getByText(text, { exact: true }).waitFor();
  const finish = () => page.evaluate(() => test.finish());
  const normal = '已核对右方目标、主键和写入值';
  const start = async () => { await click('开始全表对比'); await row(1).waitFor(); };

  await mode('legacy');
  await click('开始全表对比');
  await wait(/对比报告缺少同步权限/);
  assert.deepEqual((await requests('compare'))[0].match, { kind: 'primary' });
  assert.deepEqual((await requests('compare'))[0].ignored, []);
  assert.deepEqual((await requests('compare'))[0].mapping, { kind: 'names' });
  assert.deepEqual(await requests('mapping'), []);
  assert.deepEqual(await requests('fields'), []);
  assert.deepEqual(await requests('keys'), []);
  await mode('missing-match');
  await click('开始全表对比');
  await wait(/对比报告.*匹配键/);
  await mode('missing-mapping');
  await click('开始全表对比');
  await wait(/对比报告与字段映射/);
  for (const scenario of ['missing-ignored', 'unexpected-ignored']) {
    await mode(scenario);
    await click('开始全表对比');
    await wait(/对比报告.*忽略列/);
  }
  assert.equal((await requests('page')).length, 0);
  await mode('bad-page');
  await click('开始全表对比');
  await wait(/差异页缺少行标识/);
  await mode('disabled');
  await click('开始全表对比');
  await wait('目标连接只读。');
  assert.equal(await dialog.getByRole('checkbox').count(), 0);
  assert.equal(await button('预览同步').count(), 0);
  await click('导出匹配差异 JSON (504)');
  await wait('已导出 504 条差异。');
  assert.equal((await requests('export')).at(-1).format, 'json');
  await mode('normal');
  await click('重新全表对比');
  await row(1).waitFor();
  await filter('left');
  await wait('匹配 501 条');
  for (let i = 0; i < 10; i++) {
    await click('选择本页');
    await wait('已选 ' + (i+1)*50 + ' / 500 条 · 当前页外 ' + i*50 + ' 条');
    await click('差异下一页');
  }
  await wait('已选 500 / 500 条 · 当前页外 500 条');
  assert.ok(await row(501).isDisabled() && await button('选择本页').isDisabled());
  await field('差异导出格式').selectOption('xlsx');
  await click('导出匹配差异 Excel (501)');
  await wait('已导出 501 条差异。');
  const allPages = (await requests('export')).at(-1);
  assert.deepEqual(Object.keys(allPages).sort(), ['action', 'filter', 'format', 'query', 'requestId', 'token']);
  assert.equal(allPages.format, 'xlsx');
  assert.equal(allPages.filter, 'left');
  assert.equal(allPages.query, '');
  assert.equal(allPages.token, (await requests('page')).at(-1).token);
  await wait('已选 500 / 500 条 · 当前页外 500 条');
  await click('清空选择');
  await row(501).check();
  await click('差异上一页');
  await row(451).check();
  await click('差异下一页');
  assert.ok(await row(501).isChecked());
  await row(501).uncheck();
  await filter('right');
  await wait('匹配 1 条');
  assert.equal(await row(800).count(), 0);
  await filter('changed');
  await row(700).check();
  await row(701).check();
  assert.ok(await field('更新字段 title').isChecked() && await field('更新字段 note').isChecked());
  assert.equal(await field('更新字段 id').count(), 0);
  await field('更新字段 note').uncheck();
  await wait(/有 1 条更新未选中任何差异字段/);
  assert.ok(await button('预览同步').isDisabled());
  await row(701).uncheck();
  const search = field('搜索全表差异');
  await search.fill('not-present');
  assert.ok(await button('预览同步').isDisabled());
  assert.ok(await button('导出匹配差异 Excel (2)').isDisabled());
  await search.press('Enter');
  await wait('匹配 0 条');
  assert.ok(await button('导出匹配差异 Excel (0)').isDisabled());
  await wait('已选 2 / 500 条 · 当前页外 2 条');
  await page.setViewportSize({ width: 380, height: 600 });
  await page.evaluate(() => { document.documentElement.dataset.cbTheme = 'dark'; });
  assert.ok(await fits());
  await click('预览同步');
  await wait('核对同步 · 新增 1 · 更新 1');
  const preview = (await requests('syncPreview')).at(-1);
  assert.deepEqual(Object.keys(preview).sort(), ['action','fields','requestId','selected','token']);
  assert.deepEqual(preview.selected, ['r451','r700']);
  assert.deepEqual(preview.fields, ['title']);
  await wait('完整主键 {"tenant":"A","id":451}');
  const writes = dialog.getByRole('table', { name: '同步写入值' });
  assert.deepEqual(await writes.locator('tbody tr td:first-child').allTextContents(), ['tenant','id','title','note']);
  await writes.getByText('NULL', { exact: true }).waitFor();
  await click('下一条');
  await wait('完整主键 {"tenant":"A","id":700}');
  assert.deepEqual(await writes.locator('tbody tr td').allTextContents(), ['title','"label-700"','"' + 'x'.repeat(1300) + '"']);
  assert.ok(await fits());
  await field(normal).check();
  await page.keyboard.press('Escape');
  assert.equal((await requests('syncApply')).length, 0);
  await click('预览同步');
  assert.ok(!await field(normal).isChecked() && await button('确认同步 2 行').isDisabled());
  await field(normal).focus();
  await page.keyboard.press('Space');
  await mode('commit');
  await click('确认同步 2 行');
  assert.ok(await button('提交中，无法停止').isDisabled());
  await finish();
  await wait(/已同步 2 行 · 新增 1 · 更新 1/);
  const [apply] = await requests('syncApply');
  assert.deepEqual(Object.keys(apply).sort(), ['action','approval','confirmTable','requestId','token']);
  assert.equal(apply.confirmTable, 'target');
  assert.equal(apply.token, preview.token);
  assert.equal(await row(1).count(), 0);
  assert.deepEqual(await page.evaluate(() => test.refresh), []);
  assert.deepEqual(await page.evaluate(() => test.cache()), ['one::cache', 'two::cache']);

  await page.evaluate(() => { test.production = true; });
  await mode('normal');
  await start();
  await row(1).check();
  for (const scenario of ['bad-id','bad-fields','bad-env','missing-values']) {
    await mode(scenario);
    await click('预览同步');
    await wait(/同步预览与勾选的记录或字段不符/);
    assert.equal(await button('确认同步 1 行').count(), 0);
  }
  await mode('slow');
  await click('预览同步');
  await click('停止任务');
  await finish();
  await wait('操作已取消。');
  assert.equal(await button('确认同步 1 行').count(), 0);
  await mode('expiry');
  await click('预览同步');
  const production = field('输入完整目标表名 target *');
  await production.waitFor();
  await wait(/同步预览已过期/);
  assert.equal(await production.count(), 0);
  await mode('drift');
  await click('预览同步');
  await production.fill('Target');
  await wait('请按原样输入表名，区分大小写。');
  assert.ok(await button('确认同步 1 行').isDisabled());
  assert.deepEqual((await requests('syncPreview')).at(-1).fields, []);
  await production.fill('target');
  await click('确认同步 1 行');
  await wait(/所选行原值已变化/);
  assert.equal(await button('预览同步').count(), 0);
  for (const scenario of ['wrong-count','cancel']) {
    await mode(scenario);
    await start();
    await row(1).check();
    await click('预览同步');
    await production.fill('target');
    await click('确认同步 1 行');
    if (scenario === 'cancel') {
      await click('停止任务');
      assert.equal(await page.evaluate(() => test.canceled.at(-1)), (await requests('syncApply')).at(-1).requestId);
      await finish();
      await wait(/同步已取消/);
    } else await wait(/无法确认同步结果/);
    assert.equal(await button('预览同步').count(), 0);
    assert.equal(await row(1).count(), 0);
  }
  assert.deepEqual(await page.evaluate(() => test.refresh), []);
  assert.deepEqual(await page.evaluate(() => test.cache()), ['one::cache', 'two::cache']);
  await click('选择忽略列');
  assert.deepEqual((await requests('fields')).at(-1).match, { kind: 'primary' });
  assert.equal(await field('忽略列 tenant').count(), 0);
  assert.equal(await field('忽略列 id').count(), 0);
  await field('忽略列 note').check();
  await field('忽略列 title').check();
  await wait(/已忽略 2 列：title、note/);
  await wait(/仅核对记录是否存在/);
  assert.ok(await fits());
  await mode('included-ignored');
  await click('开始全表对比');
  await wait(/对比报告.*忽略列/);
  await mode('normal');
  await start();
  assert.deepEqual((await requests('compare')).at(-1).ignored, ['title', 'note']);
  await wait('匹配 502 条');
  await wait(/已忽略 2 列：title、note/);
  assert.doesNotMatch(await dialog.innerText(), /private-|label-1/);
  await row(2).check();
  await row(1).check();
  await search.fill('private-');
  await search.press('Enter');
  await wait('匹配 0 条');
  for (const scenario of ['bad-fields', 'incomplete-values', 'extra-values', 'invalid-values', 'unexpected-converted']) {
    await mode(scenario);
    await click('预览同步');
    await wait(/同步预览与勾选的记录或字段不符/);
    assert.equal(await button('确认同步 2 行').count(), 0);
  }
  await mode('normal');
  await click('预览同步');
  await production.waitFor();
  assert.deepEqual((await requests('syncPreview')).at(-1).fields, []);
  await wait(/整行新增仍写入忽略列/);
  const inserted = writes.locator('tbody tr');
  assert.equal(await inserted.count(), 4);
  assert.match(await inserted.nth(2).locator('td').first().innerText(), /title.*忽略列/s);
  assert.equal(await inserted.nth(2).locator('td').last().textContent(), JSON.stringify('private-'.repeat(400)));
  assert.match(await inserted.nth(3).locator('td').first().innerText(), /note.*忽略列/s);
  assert.equal(await inserted.nth(3).locator('td').last().innerText(), 'NULL');
  assert.ok(await fits());
  await click('下一条');
  assert.equal(await inserted.nth(2).locator('td').last().textContent(), '"label-1"');
  await click('调整选择');
  await click('字段映射');
  assert.equal(await field('映射匹配方式').inputValue(), 'primary');
  assert.equal(await field('右方列 title').inputValue(), 'title');
  assert.equal(await field('右方列 tenant').locator('option[value=title]').count(), 0);
  assert.equal(await field('右方列 note').locator('option[value=owner]').count(), 0);
  assert.ok(await button('应用映射').isDisabled());
  await field('右方列 id').selectOption('target_id');
  await field('右方列 note').selectOption('memo');
  await field('右方列 tenant').selectOption('owner');
  assert.ok(await fits());
  await click('应用映射');
  assert.equal(await button('加载业务键').count(), 0);
  assert.equal(await button('预览同步').count(), 0);
  assert.doesNotMatch(await dialog.innerText(), /已忽略 2 列/);
  const pairs = { kind: 'pairs', key: 'primary', stamp: 'd'.repeat(64), pairs: [
    { left: 'tenant', right: 'owner' }, { left: 'id', right: 'target_id' },
    { left: 'title', right: 'title' }, { left: 'note', right: 'memo' },
  ] };
  await click('选择忽略列');
  await field('忽略列 note').check();
  assert.deepEqual((await requests('fields')).at(-1).mapping, pairs);
  await start();
  assert.deepEqual((await requests('compare')).at(-1).mapping, pairs);
  await wait(/已忽略 1 列：note → memo/);
  await row(1).check();
  await click('预览同步');
  await production.waitFor();
  assert.deepEqual(await inserted.locator('td:first-child').allTextContents(),
    ['tenant → owner','id → target_id','title → title','note → memo忽略列']);
  assert.equal(await inserted.nth(3).locator('td').last().innerText(), 'NULL');
  assert.ok(await fits());
  await click('调整选择');
  await click('选择忽略列');
  await click('清空忽略');
  await click('恢复同名匹配');
  assert.equal(await row(1).count(), 0);
  await page.evaluate(() => { test.convert = true; document.documentElement.dataset.cbTheme = 'dark'; });
  await page.setViewportSize({width:380,height:590});
  await click('字段映射');
  const allow = field('允许类型转换');
  assert.ok(!await allow.isChecked());
  assert.equal(await field('右方列 title').locator('option[value=amount]').count(),0);
  assert.equal(await field('右方列 tenant').locator('option[value=id]').count(),0);
  await allow.check();
  assert.match(await field('右方列 tenant').locator('option[value=id]').innerText(),/转换/);
  assert.equal(await field('右方列 title').locator('option[value=tenant]').count(),0);
  await field('右方列 title').selectOption('amount');
  await field('右方列 note').selectOption('memo');
  assert.ok(await button('应用映射').isDisabled());
  await field('已核对类型变化').check();
  assert.ok(await fits());
  await click('应用映射');
  await click('选择忽略列');
  await field('忽略列 note').check();
  await start();
  assert.deepEqual((await requests('compare')).at(-1).mapping.pairs.slice(2),[
    {left:'title',right:'amount',conversion:{engine:'postgresql',from:'integer',to:'text',kind:'integerToText'}},
    {left:'note',right:'memo',conversion:{engine:'postgresql',from:'text',to:'integer',kind:'textToInteger'}},
  ]);
  await row(1).check();
  await row(2).check();
  await row(700).check();
  assert.equal(await field('更新字段 note').count(),0);
  assert.match(await dialog.getByRole('table').innerText(),/title → amount（integer → text） = "0018"/);
  for (const scenario of ['legacy-converted','mismatched-converted','ignored-converted','missing-converted',
    'lossy-converted','phantom-converted']) {
    await mode(scenario);
    await click('预览同步');
    await wait(/同步预览与勾选的记录或字段不符/);
    assert.equal(await button('确认同步 3 行').count(),0);
    assert.equal(await writes.count(),0);
  }
  await mode('normal');
  await click('预览同步');
  await production.waitFor();
  assert.deepEqual((await requests('syncPreview')).at(-1).fields,['title']);
  assert.deepEqual(await writes.locator('th').allTextContents(),['左方列 → 右方写入列','右方原值','左方原值','拟写值']);
  assert.deepEqual(await inserted.nth(2).locator('td').allTextContents(),['title → amount（integer → text）','无此主键','18','"18"']);
  assert.deepEqual(await inserted.nth(3).locator('td').allTextContents(),['note → memo（text → integer）忽略列','无此主键','"42"','42']);
  assert.ok(await fits());
  await click('下一条');
  assert.deepEqual(await inserted.nth(2).locator('td').allTextContents(),['title → amount（integer → text）','无此主键','NULL','NULL']);
  assert.deepEqual(await inserted.nth(3).locator('td').allTextContents(),['note → memo（text → integer）忽略列','无此主键','NULL','NULL']);
  await click('下一条');
  assert.deepEqual(await writes.locator('td').allTextContents(),['title → amount（integer → text）','"0018"','23','"23"']);
  assert.ok(await button('确认同步 3 行').isDisabled());
  await production.fill('target');
  assert.ok(await button('确认同步 3 行').isEnabled());
  assert.ok(await fits());
  await click('调整选择');
  await click('恢复同名匹配');
  await page.evaluate(() => { test.convert = false; test.temporal = true; });
  await click('字段映射');
  await allow.check();
  const event = field('右方列 event_at');
  assert.equal(await event.inputValue(),'');
  assert.equal(await event.locator('option[value=zoned]').count(),0);
  await event.selectOption('event_at');
  await wait(/仅调整小数秒位数，不转换时区/);
  assert.ok(await fits());
  await click('取消映射');
  await page.evaluate(() => { test.temporal = false; });
  await mode('normal');
  await start();
  assert.deepEqual((await requests('compare')).at(-1).ignored, []);
  await row(1).check();
  await click('预览同步');
  await production.fill('target');
  await page.evaluate(() => test.reconnect());
  await wait(/连接或表已变化/);
  assert.equal(await button('确认同步 1 行').count(), 0);
  assert.equal((await requests('syncApply')).length, 4);
  assert.deepEqual(errors, []);
  console.log('PASS — cross-page selection, mixed writes, typed conversions, rejected lossy previews, production and stale sessions.');
} finally { await browser.close(); }

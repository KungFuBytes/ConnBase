// In-memory SQL sessions and a simulated host. No database, file export or saved profile.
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
        import { ObjectTree } from '../plugins/workbenches/data/src/renderer/components/layout/ObjectTree';
        import { useAppStore } from '../src/renderer/store/useAppStore';
        const mysql = { id: 'outside', type: 'mysql', env: 'dev', name: 'MySQL' };
        const source = { id: 'one', type: 'postgresql', env: 'dev', name: 'Source' };
        const target = { id: 'two', type: 'postgresql', env: 'prod', name: 'Target' };
        const tables = ['items', 'notes', 'log', 'archive'].map(name => ({ name, type: 'table' }));
        const tree = { databases: [{ name: 'db', schemas: ['public', 'other'].map(name => ({
          name, tables, views: [],
        })) }] };
        const destination = structuredClone(tree);
        destination.databases[0].schemas.push({ name: 'empty', tables: [], views: [] });
        destination.databases[0].schemas[1].views.push({ name: 'occupied', type: 'view' });
        destination.databases.push({ name: 'blank', schemas: [{ name: 'new_space', tables: [], views: [] }] });
        let catalogs = { one: tree, two: destination };
        useAppStore.setState({
          connections: [source, target, mysql], sqlTrees: catalogs,
          statuses: Object.fromEntries([source, target, mysql].map(c => [c.id, { status: 'connected' }])),
        });
        window.tabs = () => useAppStore.getState().tabs;
        window.calls = 0;
        const root = createRoot(document.getElementById('root'));
        window.catalogConflict = name => {
          const trees = structuredClone(catalogs);
          if (name) trees.two.databases[0].schemas[1].tables.push({ name, type: 'table' });
          useAppStore.setState({ sqlTrees: trees });
        };
        window.reconnect = () => useAppStore.setState(s => ({ statuses: { ...s.statuses, two: { status: 'connected' } } }));
        window.readOnly = value => useAppStore.setState(s => ({
          connections: s.connections.map(c => c.id === 'two' ? { ...c, readOnly: value } : c),
        }));
        window.switchEngine = type => {
          const first = { ...source, type };
          const second = { ...target, type, env: 'dev' };
          const db = type === 'sqlite' ? 'QA 文件.sqlite' : 'db';
          const catalog = { databases: [{ name: db, tables, views: [] }] };
          catalogs = { one: catalog, two: structuredClone(catalog) };
          catalogs.two.databases.push({ name: 'empty_db', tables: [], views: [] });
          useAppStore.setState({ connections: [first, second], sqlTrees: catalogs });
          root.render(<ObjectTree key={type} connection={first} filter="" />);
        };
        window.requests = [];
        window.refresh = [];
        window.cache = () => Object.keys(useAppStore.getState().tableStructures);
        window.seed = () => useAppStore.setState({ tableStructures: { 'one::cache': {}, 'two::cache': {} } });
        window.mode = 'ok';
        let plan, proposed;
        window.transferRequests = [];
        window.transferReads = [];
        let transferPlan;
        window.nexusApi = { io: {
          onProgress: () => () => {},
          transferBatch: async request => {
            window.transferRequests.push(structuredClone(request));
            if (request.action === 'preview-created') {
              const tables = request.items.map(item => {
                const { table } = item.target;
                const parent = table === 'items_copy' && request.items.some(i => i.target.table === 'notes_copy');
                return {
                  sourceTable: item.source.table, targetTable: table, total: 1, mode: item.mode,
                  dependsOn: parent ? ['notes_copy'] : [],
                  satisfiedParents: [],
                  externalParents: table === 'retry_items' ? ['"other"."retry_notes"', '"other"."archive"'] : [],
                  selfReference: false, verifiedReferences: parent ? 1 : table === 'retry_items' ? 2 : 0,
                  counts: { insert: 1, update: 0, skip: 0, unchanged: 0 },
                  sample: [Object.fromEntries(item.mapping.map(m => [m.target, m.target === 'description' ? table : 1]))],
                  decisions: [{ action: 'insert', before: null }],
                };
              });
              transferPlan = { token: crypto.randomUUID(), tables };
              return { kind: 'preview', preview: structuredClone(transferPlan) };
            }
            if (request.action !== 'apply' || request.token !== transferPlan?.token) throw Error('Wrong transfer request');
            const checks = transferPlan.tables.map(({sourceTable,targetTable,counts,mode}) => ({
              sourceTable, targetTable, counts, mode, scope: 'table', expectedRows: 1, verifiedRows: 1, status: 'committed',
            }));
            transferPlan = undefined;
            return { kind: 'report', report: { reportToken: 'transfer-report', completedAt: new Date().toISOString(), checks } };
          },
        }, sql: {
          getSchemaTree: async id => {
            window.refresh.push(id);
            if (window.mode === 'slow-refresh') await new Promise(resolve => { window.finishRefresh = resolve; });
            return catalogs[id];
          },
          schemaDeployment: async request => {
            window.requests.push(structuredClone(request));
            const { action } = request;
            const mode = window.mode;
            if (action === 'cancel') return { kind: 'cancel', accepted: true };
            if (action === 'export') return { kind: 'export', saved: mode !== 'discard' };
            if (action === 'preview') {
              if (mode === 'denied') return { kind: 'error', message: '目标连接器不支持结构部署。' };
              if (mode === 'occupied') return { kind: 'error', message: '目标表已存在，无法创建。' };
              proposed = request.pairs;
              const engine = useAppStore.getState().connections[0].type;
              const build = ({ source, target, mode: operation }, i) => {
                const id = 'step-' + i;
                const name = (engine === 'sqlite' ? 'main' : target.schema || target.database) + '.' + target.table;
                if (operation === 'reference') return { mode: operation, sourceTable: source.table,
                  targetTable: target.table, blocked: [], steps: [] };
                if (operation === 'create') return { mode: operation, sourceTable: source.table,
                  targetTable: target.table, blocked: [], steps: [
                    { id, kind: 'table', name: target.table, dependsOn: [], sql: 'CREATE TABLE ' + name + ' (id INTEGER PRIMARY KEY, description TEXT)' },
                  ] };
                return { mode: operation, sourceTable: source.table, targetTable: target.table, blocked: ['保留目标主键'],
                  steps: mode === 'empty' ? [] : [
                    { id, kind: 'column', name: 'memo', dependsOn: [], sql: 'ALTER TABLE ' + name + ' ADD COLUMN memo TEXT;' },
                    { id: id + '-2', kind: 'column', name: 'tail', dependsOn: [id], sql: 'ALTER TABLE ' + name + ' ADD COLUMN tail TEXT;' },
                    { id: id + '-3', kind: 'index', name: 'idx_memo', dependsOn: [id + '-2'], sql: 'CREATE INDEX idx_memo ON ' + name + ' (tail);' },
                  ] };
              };
              const current = { token: crypto.randomUUID(), engine, production: engine === 'postgresql',
                expiresAt: Date.now() + (mode === 'expires' ? 1400 : 300000), tables: request.pairs.map(build) };
              if (mode === 'mismatch') current.tables[0].targetTable = 'unexpected';
              if (mode === 'missing') current.tables[0].steps[1].dependsOn = ['absent'];
              if (mode === 'fk' || mode === 'fk-order' || mode === 'fk-cycle' || mode === 'fk-extra') {
                const [child, parent] = current.tables;
                child.steps[0].dependsOn = ['step-1'];
                child.steps[0].sql += ' REFERENCES ' + request.pairs[1].target.schema + '.' + parent.targetTable + ' (id)';
                if (mode === 'fk-cycle') parent.steps[0].dependsOn = ['step-0'];
                if (mode === 'fk-extra') parent.targetTable = child.targetTable;
                if (mode !== 'fk-order') current.tables.reverse();
              }
              if (mode === 'fk-partial' || mode === 'fk-uncertain') {
                const [parent, child] = current.tables;
                child.steps[0].dependsOn = [parent.steps[0].id];
                const archive = mode === 'fk-partial' ? ', owner_id INTEGER REFERENCES other.archive (id)' : '';
                child.steps[0].sql = 'CREATE TABLE other.' + child.targetTable +
                  ' (id INTEGER REFERENCES other.' + parent.targetTable + ' (id)' + archive + ')';
                if (archive) child.existingParents = ['archive'];
              }
              if (mode === 'missing-reference') return { kind: 'error', message: '请添加被引用的父表。' };
              if (mode.startsWith('ref-')) {
                const [child, parent] = current.tables;
                child.existingParents = ['retry_notes', 'archive'];
                child.steps[0].sql = 'CREATE TABLE other.retry_items (id INTEGER REFERENCES other.retry_notes (id), owner_id INTEGER REFERENCES other.archive (id))';
                if (mode === 'ref-unused') delete child.existingParents;
                if (mode === 'ref-empty') child.existingParents = [];
                if (mode === 'ref-one-unused') child.existingParents.pop();
                if (mode === 'ref-source') child.existingParents = [parent.sourceTable];
                if (mode === 'ref-duplicate') child.existingParents.push(parent.targetTable);
                if (mode === 'ref-self') child.existingParents = [child.targetTable];
                if (mode === 'ref-step') parent.steps.push({ ...child.steps[0], id: 'extra', name: parent.targetTable });
                if (mode === 'ref-blocked') parent.blocked.push('不应出现');
                if (mode === 'ref-nested') parent.existingParents = [parent.targetTable];
                if (mode === 'ref-sql') child.steps[0].existingParents = [parent.sourceTable];
                if (mode === 'ref-order') current.tables.reverse();
              }
              if (mode === 'legacy') delete current.tables[0].mode;
              if (mode === 'wrong-mode') current.tables[0].mode = 'alter';
              if (mode === 'wrong-name') current.tables[0].steps[0].name = 'another';
              if (mode === 'wrong-kind') current.tables[0].steps[0].kind = 'column';
              if (mode === 'extra-create') current.tables[0].steps.push({ ...current.tables[0].steps[0], id: 'other' });
              const clocks = {
                'clock-duplicate': { onInsert: ['added', 'added'], onUpdate: [] },
                'clock-raw': { onInsert: ['now()'], onUpdate: [] },
                'clock-extra': { onInsert: ['added'], onUpdate: [], sql: 'DEFAULT' },
                'clock-incomplete': { onInsert: ['added'] },
                'clock-wrong-engine': { onInsert: [], onUpdate: ['changed'] },
                'clock-empty': { onInsert: [], onUpdate: [] },
              };
              if (Object.hasOwn(clocks, mode)) current.tables[0].clockColumns = clocks[mode];
              if (mode === 'wrong-alter') current.tables[0].steps[0].kind = 'table';
              if (mode === 'slow') await new Promise(resolve => { window.finish = resolve; });
              plan = current;
              return { kind: 'preview', plan: current };
            }
            if (action !== 'apply' || request.token !== plan.token) throw Error('Unexpected request');
            if (mode === 'changed') return { kind: 'error', message: '目标表结构已变化，请重新预览。' };
            if (mode === 'stop') await new Promise(resolve => { window.finish = resolve; });
            const steps = plan.tables.flatMap(t => t.steps.filter(s => request.selected.includes(s.id))
              .map(s => ({ name: s.name, kind: s.kind, targetTable: t.targetTable, status: 'applied',
                ...(t.existingParents ? { existingParents: t.existingParents } : {}) })));
            if (mode === 'fk-partial') steps[1].status = 'not-run';
            if (mode === 'fk-uncertain') steps[1].status = 'unknown';
            if (mode === 'ref-bad-report') {
              steps[0].status = 'not-run';
              steps[0].existingParents = ['wrong_parent'];
            }
            if (mode === 'stop') steps.forEach((s, i) => { s.status = ['rolled-back', 'unknown', 'not-run'][i]; });
            if (mode === 'bad-report') steps.pop();
            for (const { target, mode: operation } of proposed) {
              if (operation !== 'create' || !steps.some(s => s.targetTable === target.table && s.status === 'applied')) continue;
              const next = structuredClone(catalogs[target.connectionId]);
              const db = next.databases.find(d => d.name === target.database);
              const scope = target.schema ? db.schemas.find(s => s.name === target.schema) : db;
              scope.tables.push({ name: target.table, type: 'table' });
              catalogs = { ...catalogs, [target.connectionId]: next };
            }
            const reportToken = steps[0]?.kind === 'table' ? 'created-' + steps[0].targetTable : 'host-report';
            return { kind: 'report', report: { reportToken, completedAt: new Date().toISOString(),
              transferReady: steps.length > 0 && steps.every(s=>s.kind==='table' && s.status==='applied'),
              steps, message: mode === 'stop' ? '已中止' : '逐步回查完成' } };
          },
          getTableStructure: async (id, database, table, schema) => {
            window.calls++;
            const columns = [{ name: 'id', type: 'integer', primaryKey: true, nullable: false, defaultValue: null }];
            if (window.transferState) {
              window.transferReads.push({ connectionId: id, database, table, schema });
              if (table === 'retry_items' || (table === 'items' && window.mode === 'ref-ok'))
                columns.push({ name: 'owner_id', type: 'integer', primaryKey: false, nullable: true, defaultValue: null });
              else columns.push({ name: 'description', type: 'text', primaryKey: false, nullable: true, defaultValue: null });
              if (id === 'two' && table === 'items_copy') {
                if (window.transferState === 'missing') throw Error('Missing test table');
                if (window.transferState === 'wrong-schema') schema = 'other';
                if (window.transferState === 'wrong-name') columns[1].name = 'different';
                if (window.transferState === 'wrong-type') columns[1].type = 'integer';
                if (window.transferState === 'no-key') columns[0].primaryKey = false;
              }
              return { database, table, schema, columns, indexes: [], foreignKeys: [], ddl: '' };
            }
            if (id === 'one') columns.push({ name: window.drift ? 'changed' : 'description', type: 'text',
              primaryKey: false, nullable: true, defaultValue: null });
            if (id === 'one' && window.more) columns.push({ name: 'tail', type: 'text',
              primaryKey: false, nullable: true, defaultValue: null });
            return { database, table, schema, columns, indexes: [], foreignKeys: [], ddl: '' };
          },
        }};
        root.render(<ObjectTree connection={source} filter="" />);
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
  await page.route('http://localhost/', r => r.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root"></div>' }));
  await page.goto('http://localhost/');
  for (const item of bundle.output) {
    if (item.fileName.endsWith('.css')) await page.addStyleTag({ content: item.source });
    if (item.type === 'chunk' && item.isEntry) await page.addScriptTag({ content: item.code, type: 'module' });
  }
  const dialog = page.getByRole('dialog', { name: '对比表结构' });
  const click = name => dialog.getByRole('button', { name, exact: true }).click();
  const openStructure = async () => {
    await page.getByText('items', { exact: true }).first().click({ button: 'right' });
    await page.getByRole('menu').getByRole('menuitem', { name: '对比表结构', exact: true }).click();
  };
  await openStructure();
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
  const deploy = page.getByRole('dialog', { name: '部署结构' });
  const button = name => deploy.getByRole('button', { name, exact: true });
  const field = name => deploy.getByLabel(name, { exact: true });
  const check = name => field(name).check();
  const press = name => button(name).click();
  const mode = name => page.evaluate(value => { window.mode = value; }, name);
  const requests = action => page.evaluate(a => window.requests.filter(r => r.action === a), action);
  const fits = () => deploy.evaluate(el => [el, el.querySelector('.cbui-dialog-body')].every(n => n.scrollWidth <= n.clientWidth));
  const chooseTarget = async (db, schema) => {
    await openStructure();
    await connection.selectOption('two');
    await dialog.getByLabel('目标数据库 *').selectOption(db);
    if (schema) await dialog.getByLabel('目标 Schema *').selectOption({ label: schema });
    await dialog.getByLabel('目标表 *').selectOption('items');
  };
  const first = 'items · 新增列 memo';
  const second = 'items · 新增列 tail';
  const index = 'items · 新建索引 idx_memo';
  const approval = '已核对上述目标表和 SQL，确认变更结构';
  const open = async (value = 'ok') => {
    await mode(value);
    await click('部署结构');
    await deploy.waitFor();
  };
  const back = async () => { await press('返回对比'); await deploy.waitFor({ state: 'hidden' }); };
  const prepare = button('准备传输新表数据');
  const blocked = async () => assert.ok(!await prepare.count() || await prepare.isDisabled());
  const transfer = page.getByRole('dialog', { name: '新表数据传输', exact: true });
  const transferButton = name => transfer.getByRole('button', { name, exact: true });
  const selectTable = name => transfer.getByLabel('传输目标表 ' + name, { exact: true });
  const confirmTable = n => transfer.getByLabel('确认第 ' + n + ' 张目标表名', { exact: true });
  const preflight = transferButton('预检批次');
  const transferCalls = () => page.evaluate(() => window.transferRequests);
  const transferState = value => page.evaluate(state => {
    window.transferReads = [];
    window.transferState = state;
  }, value);
  const verifyPreflight = async (token, pairs, fields) => {
    const request = (await transferCalls()).at(-1);
    assert.ok(request.requestId);
    assert.deepEqual(request, {
      requestId: request.requestId, action: 'preview-created', reportToken: token,
      items: pairs.map(({source,target}) => ({ source, target, mode: 'append',
        mapping: fields.map(name => ({source:name, target:name})) })),
    });
  };

  await chooseTarget('db', 'other');
  await page.evaluate(() => { window.more = true; window.seed(); });
  await click('对比结构');
  const draft = dialog.getByRole('checkbox');
  assert.ok(await draft.nth(1).isDisabled());
  await draft.first().check();
  await draft.nth(1).check();
  await draft.first().uncheck();
  assert.ok(await draft.nth(1).isDisabled() && !await draft.nth(1).isChecked());
  await draft.first().check();
  await open();
  await field(first).waitFor();
  assert.deepEqual((await requests('preview'))[0].pairs, [{
    mode: 'alter',
    source: { connectionId: 'one', database: 'db', schema: 'public', table: 'items' },
    target: { connectionId: 'two', database: 'db', schema: 'other', table: 'items' },
  }]);
  assert.ok(await fits());
  assert.ok(await button('核对部署').isDisabled() && !await field(first).isChecked());
  await deploy.getByText(/无法部署 · 保留目标主键/).waitFor();
  assert.ok(await field(second).isDisabled() && await field(index).isDisabled());
  await check(first);
  await check(second);
  await check(index);
  await field(first).uncheck();
  assert.ok(!await field(second).isChecked() && !await field(index).isChecked() && await field(index).isDisabled());
  await check(first);
  await press('添加表对');
  assert.equal(await field(first).count(), 0);
  assert.ok(await button('重新预览').isDisabled());
  assert.doesNotMatch(await field('参考表 2 *').innerText(), /items/);
  await field('参考表 2 *').selectOption('notes');
  assert.equal(await field('目标表 2 *').inputValue(), 'notes');
  await field('目标表 2 *').selectOption('archive');
  await press('添加表对');
  await field('参考表 3 *').selectOption('log');
  await press('重新预览');
  await field(first).waitFor();
  assert.ok(!await field(first).isChecked());
  assert.deepEqual((await requests('preview')).at(-1).pairs.map(p => [p.source.table, p.target.table]),
    [['items', 'items'], ['notes', 'archive'], ['log', 'log']]);
  await check('log · 新增列 memo');
  await check(first);
  await check(second);
  await check(index);
  await press('核对部署');
  assert.equal(await deploy.getByText(/archive/).count(), 0);
  await deploy.getByText(/每张目标表还需在系统弹窗确认/).waitFor();
  const items = field('输入完整目标表名 items *');
  await items.fill('Items');
  await deploy.getByText(/区分大小写/).waitFor();
  await field('输入完整目标表名 log *').fill('log');
  assert.ok(await button('确认部署 4 步').isDisabled());
  await items.fill('items');
  await press('调整选择');
  await press('核对部署');
  assert.equal(await items.inputValue(), '');
  assert.equal((await requests('apply')).length, 0);
  await items.fill('items');
  await field('输入完整目标表名 log *').fill('log');
  assert.ok(await fits());
  await press('确认部署 4 步');
  await deploy.getByText(/已生效 4 \/ 4 步/).waitFor();
  const [applied] = await requests('apply');
  assert.deepEqual(Object.keys(applied).sort(), ['action', 'confirmTables', 'requestId', 'selected', 'token']);
  assert.deepEqual(applied.selected, ['step-0', 'step-0-2', 'step-0-3', 'step-2']);
  assert.deepEqual(applied.confirmTables, ['items', 'log']);
  assert.deepEqual(await page.evaluate(() => window.refresh), ['two']);
  assert.deepEqual(await page.evaluate(() => window.cache()), ['one::cache']);
  await mode('discard');
  await press('导出审计记录');
  await deploy.getByText('已取消导出。').waitFor();
  await mode('ok');
  await press('导出审计记录');
  await deploy.getByText('已导出审计记录。').waitFor();
  assert.deepEqual((await requests('export')).at(-1), { action: 'export', reportToken: 'host-report' });
  await blocked();
  await back();
  assert.equal(await draft.count(), 0);

  await open('empty');
  await deploy.getByText('此表没有可部署的变更。').waitFor();
  assert.ok(await button('核对部署').isDisabled());
  await back();
  await open('denied');
  await deploy.getByText('目标连接器不支持结构部署。').waitFor();
  for (const invalid of ['mismatch', 'missing', 'legacy', 'wrong-alter']) {
    await mode(invalid);
    await press('重新预览');
    await deploy.getByText(/预览中的表或前置步骤与请求不符/).waitFor();
    assert.equal(await field(first).count(), 0);
  }
  await mode('expires');
  await press('重新预览');
  await check(first);
  await press('核对部署');
  await deploy.getByText(/预览已过期/).waitFor();
  assert.equal(await items.count(), 0);
  await mode('ok');
  await press('重新预览');
  await check(first);
  await press('核对部署');
  await items.fill('items');
  await page.evaluate(() => window.reconnect());
  await deploy.getByText(/原预览已失效/).waitFor();
  assert.equal(await button('确认部署 1 步').count(), 0);
  await back();
  await open('slow');
  await press('中止预览');
  await deploy.getByText(/已请求中止/).waitFor();
  await page.evaluate(() => window.finish());
  await deploy.getByText(/已放弃本次预览/).waitFor();
  assert.equal(await field(first).count(), 0);
  await back();
  await open('slow');
  await button('中止预览').waitFor();
  await page.keyboard.press('Escape');
  await deploy.waitFor({ state: 'hidden' });
  await dialog.getByLabel('目标表 *').selectOption('notes');
  await page.evaluate(() => window.finish());
  assert.equal((await requests('cancel')).at(-1).requestId, (await requests('preview')).at(-1).requestId);
  assert.equal((await requests('apply')).length, 1);
  await page.evaluate(() => window.readOnly(true));
  await dialog.getByText(/目标连接为只读/).waitFor();
  assert.ok(await dialog.getByRole('button', { name: '部署结构' }).isDisabled());
  const operation = dialog.getByLabel('目标操作', { exact: true });
  const createName = dialog.getByLabel('新建目标表名 *', { exact: true });
  const createButton = dialog.getByRole('button', { name: '部署结构', exact: true });
  const database = dialog.getByLabel('目标数据库 *');
  const schema = dialog.getByLabel('目标 Schema *');
  assert.equal(await operation.locator('option[value="reference"]').count(), 0);
  await operation.selectOption('create');
  assert.equal(await createName.inputValue(), 'items');
  assert.equal(await dialog.getByRole('button', { name: '对比结构' }).count(), 0);
  await schema.selectOption({ label: 'empty' });
  assert.ok(await createButton.isDisabled());
  await page.evaluate(() => window.readOnly(false));
  await createButton.waitFor();
  assert.ok(await createButton.isEnabled());
  await schema.selectOption({ label: 'other' });
  assert.ok(await createButton.isDisabled());
  await createName.fill('occupied');
  assert.ok(await createButton.isDisabled());
  await database.selectOption('blank');
  assert.ok(await createButton.isDisabled());
  await schema.selectOption({ label: 'new_space' });
  for (const badName of [' ', 'a.b', 'a;DROP']) {
    await createName.fill(badName);
    assert.ok(await createButton.isDisabled());
  }
  await createName.fill('items_copy');
  await page.setViewportSize({ width: 360, height: 550 });
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
  const countBefore = await page.evaluate(() => window.calls);
  await open('occupied');
  await deploy.getByText(/目标表已存在/).waitFor();
  for (const invalid of ['legacy', 'wrong-mode', 'wrong-name', 'wrong-kind', 'extra-create',
      'clock-duplicate','clock-raw','clock-extra','clock-incomplete','clock-wrong-engine','clock-empty']) {
    await mode(invalid);
    await press('重新预览');
    await deploy.getByText(/预览中的表或前置步骤与请求不符/).waitFor();
    assert.equal(await button('核对部署').count(), 0);
  }
  const tableName = name => name + ' · 新建表 ' + name;
  await mode('ok');
  await press('重新预览');
  await field(tableName('items_copy')).waitFor();
  const createSql = deploy.getByText(/CREATE TABLE new_space.items_copy/);
  await createSql.waitFor();
  assert.equal(await createSql.evaluate(el => getComputedStyle(el).wordBreak), 'normal');
  assert.equal(await createSql.evaluate(el => getComputedStyle(el).overflowWrap), 'anywhere');
  assert.ok(await createSql.evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.match(await deploy.innerText(), /空表.*不复制.*数据/);
  await press('添加表对');
  assert.equal(await field('目标操作 2').inputValue(), 'create');
  await field('参考表 2 *').selectOption('notes');
  const moreName = field('新建目标表名 2 *');
  assert.equal(await moreName.inputValue(), 'notes');
  await moreName.fill('items_copy');
  assert.ok(await button('重新预览').isDisabled());
  await moreName.fill('notes_copy');
  assert.ok(await fits());
  for (const bad of ['fk-order','fk-cycle','fk-extra']) {
    await mode(bad);
    await press('重新预览');
    await deploy.getByText(/预览中的表或前置步骤与请求不符/).waitFor();
    assert.equal(await button('核对部署').count(),0);
  }
  await mode('fk');
  await press('重新预览');
  const creations = (await requests('preview')).at(-1);
  assert.deepEqual(creations.pairs, ['items','notes'].map(table => ({
    mode: 'create', source: { connectionId: 'one', database: 'db', schema: 'public', table },
    target: { connectionId: 'two', database: 'blank', schema: 'new_space', table: table + '_copy' },
  })));
  assert.equal(await page.evaluate(() => window.calls), countBefore);
  assert.equal((await requests('apply')).length, 1);
  await field(tableName('notes_copy')).waitFor();
  assert.ok(await field(tableName('items_copy')).isDisabled());
  await deploy.getByText('请先勾选 notes_copy',{ exact:true }).waitFor();
  await check(tableName('notes_copy'));
  await check(tableName('items_copy'));
  await field(tableName('notes_copy')).uncheck();
  assert.ok(await field(tableName('items_copy')).isDisabled());
  assert.ok(!await field(tableName('items_copy')).isChecked());
  await field(tableName('notes_copy')).focus();
  await page.keyboard.press('Space');
  await check(tableName('items_copy'));
  await press('核对部署');
  await field('输入完整目标表名 items_copy *').fill('items_copy');
  assert.ok(await button('确认部署 2 步').isDisabled());
  await field('输入完整目标表名 notes_copy *').fill('notes_copy');
  assert.ok(await fits());
  await button('确认部署 2 步').focus();
  await page.keyboard.press('Enter');
  await deploy.getByText(/已生效 2 \/ 2 步/).waitFor();
  assert.deepEqual((await requests('apply')).at(-1).confirmTables, ['notes_copy','items_copy']);
  assert.deepEqual((await requests('apply')).at(-1).selected, ['step-1','step-0']);
  assert.equal(await deploy.getByText(/原预览已失效/).count(), 0);
  await deploy.getByText('新建表 items_copy', { exact: true }).waitFor();
  await prepare.waitFor();
  for (const state of ['missing', 'wrong-schema', 'wrong-name', 'wrong-type', 'no-key']) {
    await transferState(state);
    await prepare.click();
    await deploy.getByRole('alert').waitFor();
    assert.ok(await page.evaluate(() => window.transferReads.some(t => t.table === 'items_copy')));
    assert.equal(await transfer.count(), 0);
    assert.deepEqual(await transferCalls(), []);
  }
  await transferState('ok');
  await prepare.click();
  await transfer.waitFor();
  assert.deepEqual(await transferCalls(), []);
  const created = [...creations.pairs].reverse();
  const reads = await page.evaluate(() => window.transferReads);
  for (const {source,target} of created) {
    assert.ok(reads.some(r => r.table === source.table && r.connectionId === source.connectionId));
    assert.ok(reads.some(r => r.table === target.table && r.connectionId === target.connectionId));
  }
  assert.equal(await transfer.getByRole('checkbox', {name:/^传输目标表 /}).count(), 2);
  assert.equal(await transfer.getByLabel('整批事务', {exact:true}).isChecked(), false);
  for (const [i,pair] of created.entries()) {
    assert.ok(await selectTable(pair.target.table).isChecked());
    const strategy = transfer.getByLabel('第 ' + (i+1) + ' 张表写入策略', {exact: true});
    assert.equal(await strategy.inputValue(), 'append');
    assert.ok(await strategy.isDisabled());
  }
  assert.equal(await transfer.getByLabel('新增源表').count(), 0);
  for (const label of ['返回单表','移除','读取字段']) assert.equal(await transferButton(label).count(), 0);
  await selectTable('items_copy').uncheck();
  await selectTable('notes_copy').uncheck();
  assert.ok(await preflight.isDisabled());
  await selectTable('notes_copy').check();
  await preflight.click();
  await confirmTable(1).waitFor();
  await verifyPreflight('created-notes_copy', [created[0]], ['id','description']);
  assert.equal(await transfer.getByText(/已核对父键|再次核对父键|先写父行/).count(), 0);
  assert.equal(await confirmTable(2).count(), 0);
  await confirmTable(1).fill('notes_copy');
  await transferButton('调整批次').click();
  await selectTable('items_copy').check();
  await preflight.click();
  await confirmTable(2).waitFor();
  await verifyPreflight('created-notes_copy', created, ['id','description']);
  await transfer.getByText(/需先处理的批内父表\s+notes_copy/).waitFor();
  assert.equal(await transfer.getByText(/无需等待/).count(), 0);
  assert.deepEqual(await transfer.getByText(/^已核对父键 \d+ 次$/).allTextContents(), ['已核对父键 1 次']);
  assert.equal(await confirmTable(1).inputValue(), '');
  assert.equal(await confirmTable(2).inputValue(), '');
  const submit = transferButton('确认追加 2 张表');
  await confirmTable(1).fill('items_copy');
  await confirmTable(2).fill('notes_copy');
  assert.ok(await submit.isDisabled());
  assert.equal((await transferCalls()).length, 2);
  await confirmTable(1).fill('notes_copy');
  await confirmTable(2).fill('items_copy');
  assert.ok(await transfer.evaluate(el => el.scrollWidth <= el.clientWidth));
  await submit.click();
  await transfer.getByText('本次各表已完成校验，写入 2 行。').waitFor();
  const sent = await transferCalls();
  assert.equal(sent.length, 3);
  assert.ok(sent[2].token && sent[2].token !== sent[1].reportToken && sent[2].token !== (await requests('apply')).at(-1).token);
  assert.deepEqual(sent[2], { action: 'apply', requestId: sent[2].requestId, token: sent[2].token, confirmTables: ['notes_copy','items_copy'] });
  await transferButton('返回部署结果').click();
  await deploy.getByText('新建表 items_copy', { exact: true }).waitFor();
  await blocked();
  await transferState('');
  await press('导出审计记录');
  await deploy.getByText('已导出审计记录。').waitFor();
  assert.equal((await requests('export')).at(-1).reportToken, 'created-notes_copy');
  await back();
  assert.ok(await createButton.isDisabled());
  await page.keyboard.press('Escape');

  // Recover from a committed parent and a missing child, without replaying the parent.
  await dialog.waitFor({ state: 'hidden' });
  await chooseTarget('db', 'other');
  await operation.selectOption('create');
  const referenceTable = dialog.getByLabel('参考表 *', { exact: true });
  await referenceTable.selectOption('notes');
  await createName.fill('retry_notes');
  await open();
  await press('添加表对');
  await field('参考表 2 *').selectOption('items');
  await moreName.fill('retry_items');
  const addArchive = async () => {
    await press('添加表对');
    await field('目标操作 3').selectOption('reference');
    await field('参考表 3 *').selectOption('log');
    await field('目标表 3 *').selectOption('archive');
  };
  await addArchive();
  await press('添加表对');
  await field('参考表 4 *').selectOption('archive');
  await field('新建目标表名 4 *').fill('unselected');
  await mode('fk-partial');
  await press('重新预览');
  await check(tableName('retry_notes'));
  await check(tableName('retry_items'));
  await press('核对部署');
  await field('输入完整目标表名 retry_notes *').fill('retry_notes');
  await field('输入完整目标表名 retry_items *').fill('retry_items');
  await press('确认部署 2 步');
  await deploy.getByText(/已生效 1 \/ 2 步/).waitFor();
  await blocked();
  await deploy.getByText(/已建表会保留.*再勾选和确认/).waitFor();
  assert.equal(await deploy.getByText(/缺失的子表.*引用已有父表/).count(), 0);
  assert.equal(await button('确认部署 2 步').count(), 0);
  await button('重新预览未执行的表').waitFor();
  assert.ok(await fits());
  const partial = (await requests('apply')).at(-1);
  await page.evaluate(() => window.catalogConflict('retry_items'));
  await button('重新预览未执行的表').waitFor({ state: 'hidden' });
  await deploy.getByText(/缺失的子表.*引用已有父表/).waitFor();
  await page.evaluate(() => window.catalogConflict());
  await mode('ref-ok');
  await press('重新预览未执行的表');
  await field(tableName('retry_items')).waitFor();
  assert.ok(!await field(tableName('retry_items')).isChecked());
  assert.ok(await button('核对部署').isDisabled());
  assert.deepEqual((await requests('preview')).at(-1).pairs.map(p => [p.mode,p.source.table,p.target.table]),
    [['create','items','retry_items'],['reference','log','archive'],['reference','notes','retry_notes']]);
  assert.deepEqual((await requests('apply')).at(-1), partial);
  await check(tableName('retry_items'));
  await press('核对部署');
  assert.equal(await field('输入完整目标表名 retry_items *').inputValue(), '');
  assert.ok(await button('确认部署 1 步').isDisabled());
  await field('输入完整目标表名 retry_items *').fill('retry_items');
  await mode('ref-bad-report');
  await press('确认部署 1 步');
  await deploy.getByText(/无法确认部署结果/).waitFor();
  assert.equal(await button('导出审计记录').count(), 0);
  assert.equal(await button('重新预览未执行的表').count(), 0);
  const recovered = (await requests('apply')).at(-1);
  assert.notEqual(recovered.token, partial.token);
  assert.deepEqual(recovered.selected, ['step-0']);
  assert.deepEqual(recovered.confirmTables, ['retry_items']);
  await back();
  await referenceTable.selectOption('items');
  await createName.fill('retry_items');

  const addExistingParent = async () => {
    await open('missing-reference');
    await deploy.getByText('请添加被引用的父表。').waitFor();
    await press('添加表对');
    await field('参考表 2 *').selectOption('notes');
    await field('目标操作 2').selectOption({ label: '引用已有父表' });
    const parent = field('目标表 2 *');
    assert.equal(await parent.inputValue(), '');
    assert.ok(await button('重新预览').isDisabled());
    await parent.selectOption('retry_notes');
    await field('参考表 2 *').selectOption('log');
    assert.equal(await parent.inputValue(), '');
    await field('参考表 2 *').selectOption('notes');
    assert.equal(await parent.inputValue(), '');
    await parent.selectOption('retry_notes');
    assert.ok(await fits());
  };
  await addExistingParent();
  await addArchive();
  for (const scenario of ['unused','empty','one-unused','source','duplicate','self','step','blocked','nested','sql','order']) {
    await mode('ref-' + scenario);
    await press('重新预览');
    await deploy.getByText(/预览中的表或前置步骤与请求不符/).waitFor();
    assert.equal(await button('核对部署').count(), 0);
  }
  {
    await press('添加表对');
    await field('参考表 4 *').selectOption('archive');
    await field('新建目标表名 4 *').fill('unselected');
    await mode('ref-ok');
    await press('重新预览');
    const child = field(tableName('retry_items'));
    await child.waitFor();
    assert.deepEqual((await requests('preview')).at(-1).pairs.map(p => [p.mode,p.source.table,p.target.table]),
      [['create','items','retry_items'],['reference','notes','retry_notes'],['reference','log','archive'],['create','archive','unselected']]);
    assert.ok(await child.isEnabled());
    assert.equal(await deploy.getByRole('checkbox').count(), 2);
    assert.ok(!await field(tableName('unselected')).isChecked());
    await child.focus();
    await page.keyboard.press('Space');
    await press('核对部署');
    await deploy.getByText('引用已有父表 notes → retry_notes', { exact: true }).waitFor();
    await deploy.getByText('引用已有父表 log → archive', { exact: true }).waitFor();
    assert.match(await deploy.innerText(), /不写入已有父表.*更新或删除/);
    assert.equal(await field('输入完整目标表名 retry_notes *').count(), 0);
    await field('输入完整目标表名 retry_items *').fill('retry_items');
    assert.ok(await fits());
    await press('确认部署 1 步');
    const lastApply = (await requests('apply')).at(-1);
    assert.deepEqual(lastApply.selected, ['step-0']);
    assert.deepEqual(lastApply.confirmTables, ['retry_items']);
  }
  await deploy.getByText(/已生效 1 \/ 1 步/).waitFor();
  const result = deploy.getByRole('table', { name: '逐步部署结果' }).locator('tbody tr');
  assert.equal(await result.count(), 1);
  assert.deepEqual(await result.locator('td').allTextContents(),
    ['retry_items引用已有父表 retry_notes引用已有父表 archive', '新建表 retry_items', '已生效']);
  assert.ok(await fits());
  await transferState('ok');
  await prepare.click();
  await transfer.waitFor();
  assert.equal((await transferCalls()).length, 3);
  assert.equal(await transfer.getByRole('checkbox', {name:/^传输目标表 /}).count(), 1);
  assert.equal(await transfer.getByLabel('整批事务', {exact:true}).isDisabled(), true);
  assert.ok(await selectTable('retry_items').isChecked());
  assert.doesNotMatch(await transfer.innerText(), /→ (retry_notes|archive|unselected)/);
  await preflight.click();
  await confirmTable(1).waitFor();
  assert.equal(await confirmTable(1).inputValue(), '');
  const [onlyChild] = (await requests('preview')).at(-1).pairs;
  await verifyPreflight('created-retry_items', [onlyChild], ['id','owner_id']);
  await transfer.getByText(/批外父表.*retry_notes.*archive/).waitFor();
  await transfer.getByText('已核对父键 2 次', { exact: true }).waitFor();
  await transfer.getByText('批外父表仅供核对，本次不会写入。').waitFor();
  await confirmTable(1).fill('retry_items');
  const oneTable = transferButton('确认追加 1 张表');
  assert.ok(await oneTable.isEnabled());
  await page.evaluate(() => window.reconnect());
  await transfer.getByText(/连接或表已变化/).waitFor();
  assert.ok(await oneTable.isDisabled());
  await transferButton('返回部署结果').click();
  await result.waitFor();
  await blocked();
  assert.equal((await transferCalls()).length, 4);
  await transferState('');
  await back();
  await createName.fill('unknown_parent');
  await open();
  await press('添加表对');
  await field('参考表 2 *').selectOption('notes');
  await moreName.fill('unknown_child');
  await mode('fk-uncertain');
  await press('重新预览');
  await check(tableName('unknown_parent'));
  await check(tableName('unknown_child'));
  await press('核对部署');
  await field('输入完整目标表名 unknown_parent *').fill('unknown_parent');
  await field('输入完整目标表名 unknown_child *').fill('unknown_child');
  await press('确认部署 2 步');
  await deploy.getByText(/请回查目标表/).waitFor();
  await blocked();
  assert.equal(await button('重新预览未执行的表').count(), 0);
  await back();
  await page.keyboard.press('Escape');

  await page.setViewportSize({ width: 900, height: 640 });
  await page.evaluate(() => {
    document.documentElement.dataset.cbTheme = 'light';
    window.switchEngine('sqlite');
  });
  await chooseTarget('QA 文件.sqlite');
  await open();
  await check(first);
  await press('添加表对');
  await field('参考表 2 *').selectOption('notes');
  await field('目标操作 2').selectOption('create');
  assert.equal(await moreName.inputValue(), 'notes');
  assert.ok(await button('重新预览').isDisabled());
  await moreName.fill('new_notes');
  await press('重新预览');
  await deploy.getByText(/CREATE TABLE main.new_notes/).waitFor();
  assert.deepEqual((await requests('preview')).at(-1).pairs.map(p => [p.mode, p.target.database, p.target.table]),
    [['alter', 'QA 文件.sqlite', 'items'], ['create', 'QA 文件.sqlite', 'new_notes']]);
  assert.ok(!await field(first).isChecked());
  await check(first);
  await check(tableName('new_notes'));
  await press('核对部署');
  await check(approval);
  await press('调整选择');
  await moreName.focus();
  await page.keyboard.press('Control+a');
  await page.keyboard.type('new_log');
  assert.equal(await moreName.inputValue(), 'new_log');
  assert.ok(await moreName.evaluate(el => document.activeElement === el));
  assert.equal(await button('核对部署').count(), 0);
  await back();
  await open('stop');
  await deploy.getByText(/QA 文件.sqlite \/ main/).first().waitFor();
  await check(first);
  await check(second);
  await check(index);
  await press('核对部署');
  assert.ok(await button('确认部署 3 步').isDisabled());
  await check(approval);
  await press('确认部署 3 步');
  await press('中止部署');
  await deploy.getByText(/已请求中止/).waitFor();
  const last = (await requests('apply')).at(-1);
  assert.deepEqual(last.confirmTables, ['items']);
  assert.deepEqual((await requests('cancel')).at(-1), { action: 'cancel', requestId: last.requestId });
  assert.equal(await button('确认部署 3 步').count(), 0);
  await page.evaluate(() => window.finish());
  await deploy.getByText(/请回查目标表/).waitFor();
  for (const label of ['已回滚', '结果未知', '未执行']) await deploy.getByText(label, { exact: true }).waitFor();
  await back();
  for (const [scenario, reason] of [['changed', /目标表结构已变化/], ['bad-report', /无法确认部署结果/]]) {
    await open(scenario);
    await check(first);
    await press('核对部署');
    await check(approval);
    await press('确认部署 1 步');
    await deploy.getByText(reason).waitFor();
    assert.equal(await button('导出审计记录').count(), 0);
    await back();
  }
  await click('对比结构');
  await draft.first().check();
  await dialog.getByText(/ALTER TABLE main\."items" ADD COLUMN "changed" text/).waitFor();
  await click('在目标库审阅 SQL');
  await dialog.waitFor({ state: 'hidden' });
  const sqliteTab = (await page.evaluate(() => window.tabs())).at(-1);
  assert.equal(sqliteTab.database, 'QA 文件.sqlite');
  assert.match(sqliteTab.initialSql, /ALTER TABLE main\."items" ADD COLUMN "changed" text/);
  await page.evaluate(() => window.switchEngine('mysql'));
  await chooseTarget('db');
  await open();
  await deploy.getByText(/MySQL 每步独立生效/).waitFor();
  await back();
  await operation.selectOption('create');
  await database.selectOption('empty_db');
  assert.ok(await createButton.isEnabled());
  await connection.selectOption('one');
  await database.selectOption('db');
  await createName.fill('new_items');
  await open('slow-refresh');
  await check(tableName('new_items'));
  await press('核对部署');
  await check(approval);
  await press('确认部署 1 步');
  await page.waitForFunction(() => !!window.finishRefresh);
  await deploy.getByText(/已生效 1 \/ 1 步/).waitFor();
  assert.equal(await deploy.getByText(/原预览已失效/).count(), 0);
  await page.evaluate(() => window.finishRefresh());
  await deploy.getByText('新建表 new_items', { exact: true }).waitFor();
  await blocked();
  await press('导出审计记录');
  await deploy.getByText('已导出审计记录。').waitFor();
  await back();
  assert.ok(await createButton.isDisabled());
  assert.deepEqual(errors, []);
  console.log('Structure review, empty targets, mixed CREATE/ALTER, explicit existing parents, partial recovery, production checks, cancellation, stale sessions, cache and audit export passed.');
  console.log('Created-table transfer passed: fresh mappings, independent approval, reference and unchecked exclusions, stale targets and one-shot receipt.');
} finally { await browser.close(); }

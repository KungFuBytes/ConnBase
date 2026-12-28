// Run with node tests/verifyConnectionMigration.mjs. No server, user profile or database is used.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { build } from 'vite';

const entry = resolve('tests/syntheticMigration.tsx');
const bundle = await build({
  logLevel: 'error',
  build: { write: false, rollupOptions: { input: entry } },
  plugins: [{
    name: 'synthetic-connection-import',
    resolveId(id) { if (id === entry) return entry; },
    load(id) {
      if (id === entry) return `
        import { createRoot } from 'react-dom/client';
        import '../src/renderer/index.css';
        import { ConnectionModal } from '../src/renderer/components/connection/ConnectionModal';
        import { useAppStore } from '../src/renderer/store/useAppStore';
        window.saved = [];
        window.nexusApi = { connections: {
          onTestProgress: () => () => {},
          save: async config => {
            if (window.failAt === window.saved.length) throw Error('synthetic failure');
            const record = { ...config, id: String(window.saved.length + 1) };
            window.saved.push(record);
            return record;
          },
          list: async () => ({ connections: window.saved }),
          importConfigs: async () => { window.restored = true; return { canceled: true }; },
        }};
        useAppStore.setState({ plugins: ['mysql', 'postgresql'].map(driver => ({
          driver, name: driver, id: 'drivers.' + driver, source: 'local', available: true, kind: 'connector',
          profile: { kind: 'sql', transport: 'tcp', capabilities: [] },
        })) });
        const state = useAppStore.getState();
        createRoot(document.getElementById('root')).render(<>
          <button onClick={state.openConnectionModal.bind(null, null)}>新建</button>
          <button onClick={state.importConnections}>迁入</button>
          <ConnectionModal />
        </>);
      `;
    },
  }],
});

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ offline: true });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.setContent('<div id="root"></div>');
  for (const item of bundle.output) {
    if (item.fileName.endsWith('.css')) await page.addStyleTag({ content: item.source });
    if (item.type === 'chunk' && item.isEntry) await page.addScriptTag({ content: item.code, type: 'module' });
  }
  const click = name => page.getByRole('button', { name, exact: true }).click();
  const field = label => page.getByLabel(label, { exact: true });
  const dialog = page.locator('dialog[open]').last();
  const upload = async (name, input) => page.locator('input[type=file]').setInputFiles({
    name, mimeType: 'text/plain', buffer: Buffer.from(input),
  });
  const assertWidth = async () => assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
  await click('新建');
  await click('粘贴 URI / JDBC');
  const uri = field('URI / JDBC *');
  assert.equal(await uri.getAttribute('type'), 'password');
  assert.ok(await uri.evaluate(input => document.activeElement === input));
  const rejected = new URL('mysql://db.invalid?foo=hidden');
  rejected.username = 'a';
  rejected.password = 'hidden-' + crypto.randomUUID();
  await uri.fill(rejected.toString());
  await dialog.getByText(/不支持的参数/).waitFor();
  assert.doesNotMatch(await dialog.innerText(), /hidden/);
  await uri.fill('jdbc:mysql://db.invalid/orders?user=test&password=hidden&sslMode=VERIFY_IDENTITY');
  await dialog.getByText(/TLS 校验证书/).waitFor();
  assert.doesNotMatch(await dialog.innerText(), /hidden/);
  assert.equal(await dialog.getByRole('checkbox').isChecked(), false);
  await dialog.getByRole('checkbox').check();
  await click('填入表单');
  assert.equal(await field('主机地址').inputValue(), 'db.invalid');
  assert.equal(await field('密码').inputValue(), 'hidden');
  await click('粘贴 URI / JDBC');
  assert.equal(await uri.inputValue(), '');
  await uri.fill('mysql://other.invalid/orders');
  await click('填入表单');
  assert.equal(await field('密码').inputValue(), '');
  await click('取消');
  await click('迁入');
  await click('选择并导入');
  assert.equal(await page.evaluate(() => window.restored), true);
  await click('迁入');
  await field('配置来源').selectOption('Navicat');
  await upload('test.ncx', '<!DOCTYPE Connections><Connections/>');
  await dialog.getByText(/不支持 XML/).waitFor();
  await upload('test.ncx', `<Connections Ver="1.1">
    <Connection ConnectionName="Team" ConnType="MYSQL" Host="db.invalid" Port="3306" Password="hidden"/>
    <Connection ConnectionName="Team" ConnType="POSTGRESQL" Host="pg.invalid" Port="5432"/>
    <Connection ConnectionName="Bad" ConnType="MYSQL" Host="db.invalid" SSH="true"/>
  </Connections>`);
  await dialog.getByText(/重名，已跳过/).waitFor();
  await dialog.getByText(/含隧道/).waitFor();
  await field('名称冲突').selectOption('rename');
  await dialog.getByText('改名为 Team (2)').waitFor();
  await assertWidth();
  await page.evaluate(() => { window.failAt = 1; });
  await click('迁入 2 条');
  await dialog.getByText(/第 2 条保存失败/).waitFor();
  await page.evaluate(() => { window.failAt = -1; });
  await click('迁入 1 条');
  await dialog.getByText(/已迁入 2 · 待迁入 0/).waitFor();
  await page.setViewportSize({ width: 400, height: 550 });
  await page.evaluate(() => { document.documentElement.dataset.cbTheme = 'dark'; });
  await field('配置来源').selectOption('DataGrip');
  await upload('dataSources.xml', `<project version="4"><component name="DataSourceManagerImpl">
    <data-source name="PG"><driver-ref>postgresql</driver-ref>
      <jdbc-url>jdbc:postgresql://pg.invalid/db?user=alice&amp;password=hidden&amp;sslmode=verify-full</jdbc-url>
    </data-source>
  </component></project>`);
  await dialog.getByText(/TLS 校验证书/).waitFor();
  await assertWidth();
  await click('迁入 1 条');
  await dialog.getByText(/已迁入 PG/).waitFor();
  await field('配置来源').selectOption('DBeaver');
  const connection = { name: 'Team', provider: 'mysql', configuration: { host: 'db.invalid', password: 'hidden' } };
  await upload('data-sources.json', JSON.stringify({ connections: { one: connection } }));
  await dialog.getByText('重名，已跳过').waitFor();
  await assertWidth();
  assert.doesNotMatch(await dialog.innerText(), /hidden/);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  const saved = await page.evaluate(() => window.saved);
  assert.deepEqual(saved.map(c => c.name), ['Team', 'Team (2)', 'PG']);
  assert.ok(saved.every(c => c.readOnly && !c.ssh.enabled));
  assert.doesNotMatch(JSON.stringify(saved), /hidden|jdbc:|"password":/);
  assert.deepEqual(errors, []);
  console.log('Connection migration form, XML/JSON, conflicts, retry, light/dark and small window passed.');
} finally { await browser.close(); }

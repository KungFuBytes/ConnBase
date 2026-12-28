// Uses a disposable Electron profile. No account, SQL or real exception text is supplied to the collector.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { _electron } from 'playwright';

export async function verifyDiagnosticUi(backend) {
  if (backend) assert.match(backend, /^http:\/\/127\.0\.0\.1:\d+$/);
  const profile = await mkdtemp(join(tmpdir(), 'connbase-diag-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    !/^(CONNBASE_|NEXUS_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL|NODE_OPTIONS|NODE_PATH)/i.test(k)));
  let app;
  try {
    app = await _electron.launch({ args: ['.', '--user-data-dir=' + profile], env, timeout: 60000 });
    const page = await app.firstWindow({timeout: 40000});
    page.setDefaultTimeout(20000);
    await page.getByText('连接工作台',{exact:true}).waitFor();
    await app.evaluate(({ BrowserWindow, dialog }, { backend, file }) => {
      BrowserWindow.getAllWindows()[0].setSize(1024,660);
      dialog.showOpenDialog = async () => ({ canceled:false, filePaths:[file] });
      const transport = globalThis.fetch;
      globalThis.diagnosticRequests = [];
      globalThis.fetch = async (input, opts) => {
        const path = '/api/client/diagnostics';
        if (!String(input).endsWith(path)) throw new Error('Offline');
        const reqs = globalThis.diagnosticRequests;
        reqs.push({body:opts.body, headers:opts.headers, redirect:opts.redirect, credentials:opts.credentials});
        const response = backend ? await transport(backend + path, opts) : Response.json({ code:10000 });
        if (reqs.length === 1) {
          await response.arrayBuffer();
          throw new Error('Simulate lost receipt');
        }
        return response;
      };
    }, { backend, file: resolve('examples/optional/json.cbp') });

    const state = () => page.evaluate(() => window.nexusApi.diagnostics.state());
    const requests = () => app.evaluate(() => globalThis.diagnosticRequests);
    const fail = () => page.evaluate(() => window.dispatchEvent(new ErrorEvent('error',
      { message:'SENSITIVE_TEST_SQL', filename:'SENSITIVE_TEST_PATH', error:new Error('SENSITIVE_TEST_AUTH') })));
    const initial = await state();
    assert.equal(initial.enabled,false);
    await fail();
    assert.deepEqual((await state()).recent,[]);
    assert.equal((await requests()).length,0);
    const about = page.getByRole('button',{name:'关于 ConnBase 与检查更新'});
    await about.click();
    const dialog = page.getByRole('dialog',{name:'关于 ConnBase'});
    const consent = dialog.getByRole('checkbox',{name:/收集.*客户端和插件异常/});
    await consent.check();
    await page.waitForFunction(async () => (await window.nexusApi.diagnostics.state()).enabled);
    assert.equal(await consent.isChecked(), true);
    await fail();
    await fail();
    await page.waitForFunction(async () => (await window.nexusApi.diagnostics.state()).recent.length===1);
    if (initial.destination) {
      await dialog.getByText(/上报未完成/).waitFor();
      await dialog.getByRole('button',{name:'立即重试'}).click();
      await page.waitForFunction(async () => !(await window.nexusApi.diagnostics.state()).pending);
      const reqs=await requests();
      assert.equal(reqs.length,2);
      assert.equal(reqs[0].headers['Idempotency-Key'], reqs[1].headers['Idempotency-Key']);
    } else assert.ok(!backend);

    await app.evaluate(() => process.emit('uncaughtExceptionMonitor', new Error('SENSITIVE_TEST_MAIN'), 'uncaughtException'));
    await page.keyboard.press('Escape');
    await dialog.waitFor({state:'hidden'});
    await page.evaluate(async () => {
      const {tools} = window.nexusApi;
      const preview = await tools.preview();
      await tools.install(preview.token);
    });
    const [panel] = await Promise.all([app.waitForEvent('window'),page.evaluate(()=>window.nexusApi.plugins.openPanel('tools.json'))]);
    await panel.frameLocator('iframe').getByLabel('输入文本',{exact:true}).waitFor({timeout:15000});
    await panel.frames().find(f => f.parentFrame()===panel.mainFrame()).evaluate(() => {
      setTimeout(() => { throw new Error('SENSITIVE_TEST_PLUGIN'); },0);
    });
    await page.waitForFunction(async () => (await window.nexusApi.diagnostics.state()).recent.length===3);
    await panel.close();
    await page.evaluate(()=>window.nexusApi.diagnostics.retry());
    await page.waitForFunction(async () => !(await window.nexusApi.diagnostics.state()).pending);
    const delivered=await requests();
    assert.equal(delivered.length,initial.destination?4:0);
    assert.ok(!JSON.stringify(delivered).includes('SENSITIVE_TEST'));
    for (const row of delivered) {
      assert.deepEqual(Object.keys(row.headers).sort(),['Content-Type','Idempotency-Key']);
      assert.equal(row.credentials,'omit');
      assert.equal(row.redirect,'error');
    }
    const stored = await readFile(join(profile,'diagnostics.json'),'utf8');
    assert.ok(!stored.includes('SENSITIVE_TEST'));
    assert.deepEqual(JSON.parse(stored).rows.map(r=>r.body.code),['script_error','uncaught_exception','panel_failed']);
    await about.click();
    await dialog.locator('summary').click();
    assert.ok((await dialog.innerText()).includes('tools.json'));
    assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    await consent.uncheck();
    await page.waitForFunction(async () => !(await window.nexusApi.diagnostics.state()).enabled);
    assert.equal(await consent.isChecked(), false);
    assert.deepEqual((await state()).recent,[]);
    console.log('PASS Electron consent, renderer event, main monitor, JSON plugin panel error, privacy and opt-out');
  } finally {
    await app?.close();
    await rm(profile, { recursive:true, force:true, maxRetries:4, retryDelay:200 });
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await verifyDiagnosticUi();

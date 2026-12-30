// Desktop 1.3 smoke. Run after pnpm build and pnpm build:sdk. CONNBASE_TEST_EXE selects a packaged executable.
// Only Electron's native file and confirmation dialogs are replaced. Use the bundled SDK examples.
import offlineProfile from '../dist-fixtures/offline-profile.cjs';
import { checkPanelTheme, packPanel } from '../tests/fixtures/panelTheme.mjs';
import {verifyEmbeddedPanel} from './verify-embedded-panel-ui.mjs';
import { _electron } from 'playwright';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const { createOfflineProfile } = offlineProfile;
const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packaged = process.env.CONNBASE_TEST_EXE || process.env.CONNBASE_ELECTRON_EXE;
const executablePath = packaged ? resolve(packaged) : createRequire(import.meta.url)('electron');
const samples = join(project, 'examples', 'sdk');
const evidence = join(project, 'release', 'qa', 'sdk13');
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(CONNBASE_|NEXUS_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL)/i.test(key)) delete env[key];
}
const profile = await mkdtemp(join(tmpdir(), 'connbase-extensions-'));
let desktop, page;
const sockets = new Set();
const packet = '*2\r\n$4\r\nPING\r\n$5\r\nhello\r\n';
let received = '';
const server = createServer(socket => {
  sockets.add(socket);
  socket.on('close', () => sockets.delete(socket));
  socket.on('error', () => socket.destroy());
  socket.on('data', bytes => {
    received += bytes.toString('latin1');
    if (received === packet) socket.write('$5\r\nhello\r\n');
    else if (!packet.startsWith(received)) socket.destroy();
  });
});
const button = (name, root = page) => root.getByRole('button', { name, exact:true });
const click = (name, root) => button(name, root).click();
const card = id => page.locator('[data-plugin="' + id + '"]');
const shot = (name, window = page) => window.screenshot({
  path:join(evidence, 'desktop-' + name + '.png'), animations:'disabled', scale:'css',
});
async function pick(path) {
  await desktop.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () => ({ canceled:false, filePaths:[file] });
  }, path);
}
async function install(example, id, check) {
  console.log('Installing', example);
  await pick(example === 'word-panel' ? packPanel(project,profile,example,env)
    : example==='native-panel'?join(profile,'native-panel.cbp'):join(samples, example + '.cbp'));
  await click('导入本地插件');
  const dialog = page.getByRole('dialog');
  await dialog.getByText(id, {exact:true}).waitFor();
  const preview = await dialog.innerText();
  for (const pattern of check) assert.match(preview, pattern);
  assert.ok(preview.includes('2.0.0-beta.4'), '安装前应显示最低客户端版本');
  await dialog.getByRole('checkbox').check();
  if (example === 'pipeline') await shot('pipeline-preview');
  await click('确认安装', dialog);
  await dialog.waitFor({state:'hidden'});
  await card(id).waitFor();
}
async function openLibrary() {
  await click('扩展中心');
  await page.getByRole('region', { name: '已安装插件', exact: true }).waitFor();
}
async function run(text) {
  await page.getByLabel('输入文本', {exact:true}).fill(text);
  await click('运行');
}

try {
  await mkdir(evidence, { recursive:true });
  const build = (source, name) => {
    const exe = join(profile, name+(process.platform==='win32'?'.exe':''));
    execFileSync('go', ['build', '-o', exe, source],
      {cwd:project,env:{...env,GOPROXY:'off',GOTOOLCHAIN:'local'},windowsHide:true});
    return exe;
  };
  const source = join(samples,'stdio','main.go');
  const program = build(source,'reverse');
  const demo = await readFile(source,'utf8');
  // Only the private test copy pauses between real progress requests.
  const slowSource = join(profile,'slow.go');
  await writeFile(slowSource,demo.replace('"os"','"os"\n "time"')
    .replace('seq++','seq++\n time.Sleep(1150*time.Millisecond)'));
  const slowProgram=build(slowSource,'slow');
  const wrongSource=join(profile,'mismatch.go');
  await writeFile(wrongSource,demo.replace('"example.reverse"','"example.not-reverse"'));
  const wrongProgram=build(wrongSource,'mismatch');
  const nativePanel=join(profile,'native-panel');
  await mkdir(nativePanel);
  const nativeSpec=JSON.parse(await readFile(join(samples,'stdio','manifest.json'),'utf8'));
  nativeSpec.id='example.go-panel';
  nativeSpec.name='本机进度测试';
  nativeSpec.permissions.push('ui:panel');
  nativeSpec.extension.ui=true;
  await writeFile(join(nativePanel,'manifest.json'),JSON.stringify(nativeSpec));
  await writeFile(join(nativePanel,'panel.html'),`<button>运行任务</button><button>取消任务</button><output></output>
    <script>
    const [start,stop]=document.querySelectorAll('button');
    const status=document.querySelector('output');
    start.onclick=()=>parent.postMessage({type:'connbase.run',id:'test',text:'0123456789abcdefghij'},'*');
    stop.onclick=()=>parent.postMessage({type:'connbase.cancelRun',id:'test'},'*');
    window.onmessage=({source,data})=>{
      if(source!==parent||data?.id!=='test')return;
      status.textContent=data.type==='connbase.progress'?data.percent+'%':data.error||data.result.text;
    };
    </script>`);
  execFileSync(process.execPath,[join(project,'dist-sdk','cli.cjs'),'pack',nativePanel,join(profile,'native-panel.cbp')],
    {env,windowsHide:true,stdio:'pipe'});
  const panelSource=join(profile,'panel.go');
  await writeFile(panelSource,(await readFile(slowSource,'utf8')).replace('example.go-reverse',nativeSpec.id));
  const nativeProgram=build(panelSource,'native-panel');
  createOfflineProfile(profile);
  desktop = await _electron.launch({
    executablePath, env, cwd:project, timeout:35000,
    args:['--user-data-dir=' + profile, ...(packaged ? [] : [project])],
  });
  assert.equal(resolve(await desktop.evaluate(({ app }) => app.getPath('userData'))), resolve(profile));
  await desktop.evaluate(()=>{globalThis.fetch=async()=>{throw new Error('Offline test');};});
  page = await desktop.firstWindow({timeout:20000});
  page.setDefaultTimeout(15000);
  await page.context().setOffline(true);
  await desktop.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response:1, checkboxChecked:false });
  });

  await openLibrary();
  await install('pipeline', 'example.upper-count', [/组合工具/, /example.uppercase v1\.0\.1/, /example.text-stats v1\.0\.1/]);
  const combo = card('example.upper-count');
  assert.equal(await button('打开',combo).count(),0);
  // A valid higher-version archive must reach the host check without changing the installed tool.
  const futureSource = join(profile,'future');
  const future = join(profile,'future.cbp');
  await mkdir(futureSource);
  const spec = JSON.parse(await readFile(join(samples,'pipeline','manifest.json'),'utf8'));
  await writeFile(join(futureSource,'manifest.json'),JSON.stringify({...spec, version:'2.0.0', minAppVersion:'999.0.0'}));
  execFileSync(process.execPath,[join(project,'dist-sdk','cli.cjs'),'pack',futureSource,future],{env,windowsHide:true});
  await pick(future);
  await click('导入本地插件');
  const warning = page.getByRole('alert').filter({hasText:/升级客户端.*999\.0\.0/});
  await warning.waitFor();
  assert.equal(await page.getByRole('dialog').count(),0);
  assert.equal(await page.evaluate(async()=> (await window.nexusApi.tools.list())[0].version),spec.version);
  await shot('client-requirement');
  await click('关闭',warning);
  console.log('PASS — incompatible upgrade rejected, previous plugin retained');
  await click('处理 example.uppercase v1.0.1',combo);
  await pick(join(samples,'text-stats.cbp'));
  await click('导入本地插件');
  const wrongMember=page.getByRole('dialog');
  await wrongMember.getByRole('alert').filter({hasText:'example.uppercase'}).waitFor();
  await wrongMember.getByRole('checkbox').check();
  assert.ok(await button('确认安装',wrongMember).isDisabled());
  await click('取消',wrongMember);
  await install('uppercase', 'example.uppercase', [/WebAssembly/i, /ai:tool/]);
  await click('返回原任务');
  await click('处理 example.text-stats v1.0.1',combo);
  await install('text-stats', 'example.text-stats', [/QuickJS/]);
  await click('返回原任务');
  console.log('PASS — local pipeline, blocked mismatched file, explicit dependency confirmation, resume');
  await click('打开', card('example.upper-count'));
  await run('One one Two');
  const table = page.getByRole('table', {name:'插件输出'});
  await table.waitFor();
  const rows = await table.locator('tbody tr').evaluateAll(items =>
    items.map(row => Array.from(row.cells, cell => cell.textContent)));
  assert.deepEqual(rows.sort(), [['ONE', '2'], ['TWO', '1']]);
  await shot('pipeline');
  console.log('PASS — WASM → QuickJS pipeline, table output');

  await openLibrary();
  await install('word-panel', 'example.word-panel', [/QuickJS/, /ui:panel/, /ai:tool/]);
  const words = card('example.word-panel');
  await desktop.evaluate(({dialog})=>{dialog.showMessageBox=async()=>({response:0,checkboxChecked:false});});
  await page.evaluate(()=>window.nexusApi.plugins.setAccess('example.word-panel','ai', true));
  assert.equal(await page.evaluate(async()=> (await window.nexusApi.plugins.getAccess('example.word-panel')).ai),false);
  await desktop.evaluate(({dialog})=>{dialog.showMessageBox=async()=>({response:1,checkboxChecked:false});});
  const bridge = await page.evaluate(()=>window.nexusApi.mcp.updateConfig({enabled:true,port:0}));
  const {token:mcpToken}=await page.evaluate(()=>window.nexusApi.mcp.changeClient({kind:'create',
    policy:{name:'Test',connections:['*'],tools:['builtin:*','plugin:*'],discovery:'flat'}}));
  assert.ok(bridge.running && existsSync(bridge.cliScriptPath));
  assert.equal(resolve(bridge.bridgeFilePath), resolve(profile, 'bridge.json'));
  const cli = (args, input='') => execFileSync(process.execPath,[bridge.cliScriptPath,...args,'--bridge-file',bridge.bridgeFilePath],
    {env:args[0]==='mcp'?{...env,NEXUS_BRIDGE_TOKEN:mcpToken}:env, windowsHide:true, input, encoding:'utf8', timeout:15000, stdio:'pipe'});
  const list = () => JSON.parse(cli(['plugin','list','--json']));
  const rpc = async(method,params) => {
    const reply = await fetch(bridge.mcpEndpoint, {method:'POST',
      headers:{Authorization:'Bearer '+mcpToken,'Content-Type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
    assert.equal(reply.status,200);
    return reply.json();
  };
  assert.deepEqual(list(),[]);
  await click('调用权限', words);
  const permissions = page.getByRole('dialog',{name:'调用权限',exact:true});
  for (const channel of ['AI', 'MCP', 'CLI']) {
    await click('授权 '+channel, permissions);
    await button('撤销 '+channel, permissions).waitFor();
  }
  await shot('ai');
  const [plugin] = list();
  assert.equal(plugin.id, 'example.word-panel');
  assert.equal(plugin.minAppVersion,'2.0.0-beta.4');
  const {name} = await page.evaluate(()=>window.nexusApi.plugins.getAccess('example.word-panel'));
  assert.equal((await rpc('tools/list')).result.tools.length,bridge.exposedToolCount+1);
  const input = '本地 test';
  const mcpArgs = {name,arguments:{text:input}};
  const out = JSON.parse(cli(['plugin','run',plugin.id,'--stdin','--json'],input));
  assert.equal(out.value.words,2);
  assert.deepEqual(JSON.parse((await rpc('tools/call',mcpArgs)).result.content[0].text),out);
  const stdio = JSON.parse(cli(['mcp'],JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:mcpArgs})+'\n'));
  assert.deepEqual(JSON.parse(stdio.result.content[0].text),out);
  console.log('PASS — CLI, MCP HTTP and MCP stdio use the same authorized plugin in this desktop profile');
  for (const channel of ['AI', 'MCP', 'CLI']) {
    await click('撤销 '+channel, permissions);
    await button('授权 '+channel, permissions).waitFor();
    if (channel==='MCP') {
      assert.equal((await rpc('tools/call',mcpArgs)).error.code,-32601);
      assert.equal(list()[0].id,plugin.id);
    }
  }
  assert.deepEqual(list(),[]);
  await page.evaluate(()=>window.nexusApi.mcp.updateConfig({enabled:false}));
  assert.equal(existsSync(bridge.bridgeFilePath),false);
  assert.throws(()=>list());
  await page.keyboard.press('Escape');
  await permissions.waitFor({state:'hidden'});
  const [panel] = await Promise.all([desktop.waitForEvent('window', {timeout:15000}), click('在独立窗口打开', words)]);
  panel.setDefaultTimeout(15000);
  const frame = panel.frameLocator('iframe');
  const light = await checkPanelTheme(page,frame,'light');
  assert.equal(await panel.locator('iframe').getAttribute('sandbox'),'allow-scripts allow-forms');
  assert.equal(await panel.evaluate(()=>typeof window.nexusApi),'undefined');
  const isolation = await frame.locator('body').evaluate(()=>{
    let parentAccess=false;
    try { parentAccess=!!parent.document.body; } catch {}
    return [typeof window.nexusApi, typeof window.require, typeof window.process, parentAccess];
  });
  assert.deepEqual(isolation,['undefined','undefined','undefined',false]);
  await frame.getByLabel('统计文本', {exact:true}).fill('one two');
  await click('开始统计', frame);
  await frame.getByText('统计完成', {exact:true}).waitFor();
  assert.deepEqual(await frame.locator('strong').allTextContents(), ['2','7','1']);
  await shot('panel', panel);
  await page.locator('button[title="切换深色主题"]').click();
  const dark = await checkPanelTheme(page,frame,'dark');
  assert.notEqual(dark,light);
  assert.deepEqual(await frame.locator('strong').allTextContents(), ['2','7','1']);
  assert.equal(await frame.getByLabel('统计文本', {exact:true}).inputValue(),'one two');
  await shot('panel-dark', panel);
  await page.locator('button[title="切换浅色主题"]').click();
  assert.equal(await checkPanelTheme(page,frame,'light'), light);
  console.log('PASS — SDK template inherits shared tokens and keeps text and counts on both theme switches');
  await panel.close();
  console.log('PASS — opt-in, revoke AI and independent panel');
  await verifyEmbeddedPanel({desktop,page,words,openLibrary,shot});

  await install('protocol', 'example.resp-ping', [/network:connection/, /6379/, /TCP/]);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await click('工作台');
  await page.locator('.cb-engines [data-connector]').first().waitFor();
  assert.equal(await page.locator('.cb-engines [data-connector]').count(), 1);
  await page.locator('.cb-engines [data-connector="example.resp-ping"]').click();
  await page.getByLabel('连接名称', {exact:true}).fill('RESP 本机回显');
  await page.getByLabel('主机', {exact:true}).fill('127.0.0.1');
  const port = page.getByLabel('端口', {exact:true});
  assert.equal(await port.inputValue(), '6379');
  await port.fill(String(server.address().port));
  await click('保存连接');
  await click('连接');
  await page.locator('footer').getByText('1 个活跃连接', {exact:true}).waitFor();
  await page.getByLabel('发送文本', {exact:true}).fill('hello');
  await click('发送');
  await page.locator('.px-response').getByText('hello', {exact:true}).waitFor();
  assert.equal(received, packet);
  await shot('protocol');
  await click('断开');
  await page.locator('footer').getByText('就绪', {exact:true}).waitFor();
  await click('删除');
  await click('确认删除');
  await page.getByText('暂无保存的连接', {exact:true}).waitFor();
  console.log('PASS — protocol profile and verified loopback RESP PING');

  await openLibrary();
  await install('stdio', 'example.go-reverse', [/process:local/, /本机用户权限/]);
  const reverse = card('example.go-reverse');
  await pick(program);
  await click('绑定程序', reverse);
  await button('解除绑定', reverse).waitFor();
  await click('打开', reverse);
  await run('abc');
  await page.getByText('cba', {exact:true}).waitFor();
  await shot('stdio');
  await pick(wrongProgram);
  await click('更换程序');
  await run('test');
  await page.getByText(/本机程序握手失败/).waitFor();
  await pick(slowProgram);
  await click('更换程序');
  const text='0123456789abcdefghij';
  const progress=page.getByRole('progressbar',{name:'本机程序进度'});
  await desktop.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(1024,660));
  await page.waitForFunction(()=>innerWidth<=1024);
  const dismiss=button('关闭提示');
  for(let i=await dismiss.count();i>0 && await dismiss.count();i--)
    await dismiss.first().click({timeout:1500}).catch(()=>{});
  await dismiss.first().waitFor({state:'hidden',timeout:8000});
  await run(text);
  await progress.waitFor();
  await shot('native-progress');
  await page.locator('button[title="切换深色主题"]').click();
  await shot('native-dark');
  await button('停止').focus();
  await page.keyboard.press('Enter');
  await page.getByText('已停止，本次结果已丢弃。').waitFor();
  await progress.waitFor({state:'hidden'});
  await run(text);
  await progress.waitFor();
  await page.getByText(text.split('').reverse().join(''),{exact:true}).waitFor({timeout:20000});
  await progress.waitFor({state:'hidden'});
  await page.locator('button[title="切换浅色主题"]').click();
  await pick(program);
  await click('更换程序');
  await run('测试😁ok');
  await page.getByText('ko😁试测',{exact:true}).waitFor();
  console.log('PASS — native handshake, wrong binary, progress, stop, retry beyond 10s and Unicode');
  await writeFile(program, 'changed binary');
  await run('abc');
  await page.getByText(/本机程序已变化/).waitFor();
  await click('解除绑定');
  await button('绑定程序').waitFor();
  assert.ok(await button('运行').isDisabled());
  console.log('PASS — bind, run Go stdio, unbind');
  await openLibrary();
  await install('native-panel',nativeSpec.id,[/process:local/,/ui:panel/]);
  await pick(nativeProgram);
  await click('绑定程序',card(nativeSpec.id));
  await button('解除绑定',card(nativeSpec.id)).waitFor();
  const [guest]=await Promise.all([desktop.waitForEvent('window',{timeout:15000}),click('在独立窗口打开',card(nativeSpec.id))]);
  const controls=guest.frameLocator('iframe');
  await controls.getByText('运行任务').click();
  await controls.locator('output').filter({hasText:/\d+%/}).waitFor({timeout:8000});
  await controls.getByText('取消任务').click();
  await controls.getByText('运行已取消').waitFor({timeout:5000});
  await guest.close();
  console.log('PASS — native panel consent, progress acknowledgement, cancellation and discarded response');
} catch (error) {
  if (page && !page.isClosed()) {
    console.error((await page.locator('body').innerText().catch(() => '')).slice(-1600));
    await shot('failure').catch(() => {});
  }
  throw error;
} finally {
  for (const socket of sockets) socket.destroy();
  if (server.listening) server.close();
  await desktop?.close();
  await rm(profile, { recursive:true, force:true, maxRetries:5, retryDelay:400 });
}

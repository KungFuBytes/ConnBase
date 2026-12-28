// Isolated desktop test. The only servers are a loopback MySQL fixture and a local model recorder.
// Run after pnpm build, or supply CONNBASE_TEST_EXE for an unpacked desktop build.
import offlineProfile from '../dist-fixtures/offline-profile.cjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { _electron } from 'playwright';
import { startBinlogServer } from '../tests/fixtures/mysql-binlog.cjs';
import { installBinlogPackage } from './binlog-packages.mjs';

const { createOfflineProfile } = offlineProfile;
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const qa = join(root, 'release', 'qa');
const profile = await mkdtemp(join(tmpdir(), 'connbase-ai-binlog-'));
const packaged = process.env.CONNBASE_TEST_EXE;
const env = {...process.env};
for (const k of Object.keys(env)) {
  if (/^(CONNBASE_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL|NEXUS_|DEEPSEEK_)/i.test(k)) delete env[k];
}
const captured = [];
let desktop, page, fixture, toolRequest;
const reply = (res, delta) => {
  res.setHeader('Content-Type','text/event-stream');
  res.end('data: ' + JSON.stringify({choices:[{delta}]}) + '\n\ndata: [DONE]\n\n');
};
const held = new Promise(resolve => { toolRequest = resolve; });
const server = createServer((req,res)=>{
  let raw = '';
  req.setEncoding('utf8').on('data', chunk => {raw += chunk;});
  req.on('end', () => {
    const body=JSON.parse(raw);
    captured.push(body);
    if (body.tools) { toolRequest({res,body}); return; }
    if (captured.length===2) {
      res.writeHead(503);
      res.end('provider-detail-should-stay-hidden');
    } else {
      reply(res,{content:'模拟模型回复 ' + captured.length + '。请对照原始事件核实。'});
    }
  });
});

const button = (name, context=page)=>context.getByRole('button',{name,exact:true});
const click = (name, context)=>button(name,context).click();
const shot = name=>page.screenshot({path:join(qa,'ai-binlog-'+name+'.png'),animations:'disabled',scale:'css'});
const grant = enabled=>page.evaluate(async on=>{
  const {plugins}=window.nexusApi;
  await plugins.setAccess('example.uppercase','ai',on);
  return plugins.getAccess('example.uppercase');
},enabled);

try {
  await mkdir(qa,{recursive:true});
  fixture=await startBinlogServer();
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  createOfflineProfile(profile, {
    activeProfileId:'unconfigured', permissionMode:'auto',
    profiles:[{id:'unconfigured',name:'未填写密钥',kind:'deepseek-builtin',model:'missing-key-model',
      baseUrl:'http://127.0.0.1:'+server.address().port+'/v1'},
      {id:'mock-local',name:'本机测试模型',kind:'openai-compatible',model:'mock-model',
      baseUrl:'http://127.0.0.1:'+server.address().port+'/v1'}],
  });
  desktop = await _electron.launch({ env, cwd:root, timeout:35000,
    executablePath:packaged?resolve(packaged):createRequire(import.meta.url)('electron'),
    args:['--user-data-dir='+profile,...(packaged?[]:[root])],
  });
  assert.equal(resolve(await desktop.evaluate(({app})=>app.getPath('userData'))),resolve(profile));
  await desktop.evaluate(({dialog})=>{
    globalThis.fetch=async()=>{throw Error('Offline test');};
    dialog.showMessageBox=async()=>({response:1,checkboxChecked:false});
  });
  page=await desktop.firstWindow({timeout:20000});
  page.setDefaultTimeout(12000);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.context().setOffline(true);
  await page.getByText('还没有安装连接器',{exact:true}).waitFor();
  assert.deepEqual(await page.evaluate(()=>window.nexusApi.tools.list()),[]);
  await click('扩展中心');
  const connector=await installBinlogPackage(desktop,page,'mysql');
  await installBinlogPackage(desktop,page,'binlog');
  await desktop.evaluate(({dialog},path)=>{
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]});
  },join(root,'examples','sdk','uppercase.cbp'));
  await click('导入本地插件');
  const review=page.getByRole('dialog');
  await review.getByRole('checkbox').check();
  await click('确认安装',review);
  await review.waitFor({state:'hidden'});
  await page.evaluate(async({connector,port})=>{
    const now = new Date().toISOString();
    await window.nexusApi.connections.save({
      ...connector, id:'private-id', name:'本地演示库', env:'local', groupId:'grp-local',
      host:'127.0.0.1', port, username:'private-user', database:'shop', readOnly:true,
      ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
      ssl:{enabled:false,rejectUnauthorized:true},createdAt:now, updatedAt:now,
    });
  },{connector,port:fixture.port});
  await page.reload();
  await page.locator('.cb-saved').waitFor();
  const access=await grant(true);
  assert.ok(access.ai && access.name);
  await click('工具箱');
  await click('打开',page.locator('article.ct-row').filter({hasText:'Binlog 分析'}));
  await click('连接 MySQL');
  await page.getByLabel('日志文件',{exact:true}).selectOption('mysql-bin.000001');
  await page.getByLabel('起始位置',{exact:true}).fill('195');
  await click('读取事件');
  await page.locator('.bl-table tbody tr').first().waitFor();
  await click('交给 AI 分析');
  const facts=page.getByRole('region',{name:'已读取的事实'});
  await facts.waitFor();
  assert.match(await facts.innerText(),/mysql-bin\.000001/);
  assert.equal(await button('预览并发送').isDisabled(),true);
  assert.equal(captured.length,0);
  await page.getByLabel('当前模型',{exact:true}).selectOption('mock-local');
  const question=page.getByLabel('消息草稿');
  const preview=page.getByRole('dialog',{name:'提交预览'});
  await page.waitForFunction(()=>!!document.querySelector('.cbai-actions [data-variant="primary"]:enabled'));
  await question.press('Enter');
  await preview.waitFor();
  await click('返回编辑',preview);
  await click('预览并发送');
  await preview.waitFor();
  const expected=await preview.locator('pre').allTextContents();
  assert.match(await preview.innerText(),/mock-model/);
  assert.equal(captured.length,0);
  await page.getByText('已连接 本地演示库',{exact:true}).waitFor({state:'hidden'});
  assert.equal(captured.length,0);
  await shot('preview');
  await click('确认发送',preview);
  await page.getByText(/模拟模型回复 1/).first().waitFor();
  assert.equal(captured.length,1);
  const body=captured[0];
  assert.deepEqual(body.messages,[{role:'system',content:expected[1]},{role:'user',content:expected[0]}]);
  assert.match(body.messages[1].content,/INSERT 1、UPDATE 1、DELETE 1/);
  assert.doesNotMatch(JSON.stringify(body),/private-|本地演示库|mysql-bin|orders|shop|table_id|tools\.binlog|tool_choice|uppercase|127\.0\.0\.1/);
  assert.equal(body.tools,undefined);
  await shot('result');
  console.log('PASS — summary matches the preview, consent required, no local identifiers, history or model tools.');

  await question.fill('仅解释匹配数');
  await click('预览并发送');
  await click('确认发送',preview);
  await page.getByText(/模型请求失败/).first().waitFor();
  assert.equal(await page.getByText(/provider-detail-should-stay-hidden/).count(),0);
  assert.equal(await facts.count(),1);
  assert.equal(captured[1].messages.length,2);
  assert.doesNotMatch(JSON.stringify(captured[1]),/模拟模型回复/);
  await click('重新编辑问题');
  assert.equal(await question.inputValue(),'仅解释匹配数');
  await click('预览并发送');
  await click('确认发送',preview);
  await page.getByText(/模拟模型回复 3/).first().waitFor();
  await page.getByLabel('关联连接',{exact:true}).selectOption('private-id');
  assert.equal(await question.inputValue(),'');
  assert.equal(await facts.count(),0);
  await page.locator('.cbai-thread-link').filter({hasText:'mysql-bin.000001'}).click();
  await facts.waitFor();
  await page.locator('.cbai-interpretation button').filter({hasText:'定位原日志'}).last().click();
  const reader=page.locator('.bl-reader:visible');
  const pos=reader.getByLabel('起始位置',{exact:true});
  await reader.getByLabel('日志文件',{exact:true}).locator('option[value="mysql-bin.000001"]').waitFor({state:'attached'});
  assert.equal(await pos.inputValue(),'195');
  assert.equal(await reader.getByLabel('日志文件',{exact:true}).inputValue(),'mysql-bin.000001');
  console.log('PASS — error and retry preserve previous findings, switching targets isolates chat, source reopens at 195.');

  await click('范围扫描',reader);
  await reader.getByLabel('最多事件数',{exact:true}).fill('2');
  await click('开始扫描',reader);
  await click('交给 AI 分析',reader);
  await facts.waitFor();
  assert.match(await facts.innerText(),/仅部分结果/);
  await click('预览并发送');
  await preview.waitFor();
  assert.match(await preview.innerText(),/\[195, 314\)/);
  await click('确认发送',preview);
  await page.getByText(/模拟模型回复 4/).first().waitFor();
  assert.match(captured[3].messages[1].content,/指定范围 · 仅部分结果/);
  assert.match(captured[3].messages[1].content,/INSERT 1、UPDATE 0、DELETE 0/);
  await page.locator('.cbai-interpretation button').filter({hasText:'定位原日志'}).last().click();
  await reader.getByLabel('日志文件',{exact:true}).locator('option[value="mysql-bin.000001"]').waitFor({state:'attached'});
  assert.equal(await pos.inputValue(),'195');
  assert.equal(await reader.getByLabel('结束位置',{exact:true}).inputValue(),'314');
  console.log('PASS — range preview, request and citation all use only the inspected events.');

  await click('ConnBase AI');
  await click('新对话');
  await question.fill('普通会话中撤权验证');
  await click('发送');
  let timer;
  const pending=await Promise.race([held,new Promise((_,reject)=>{
    timer=setTimeout(()=>reject(Error('No normal tool request received')),8000);
  })]).finally(()=>clearTimeout(timer));
  assert.ok(pending.body.tools.some(t=>t.function.name===access.name));
  assert.equal((await grant(false)).ai,false);
  assert.equal((await grant(true)).ai,true);
  reply(pending.res,{tool_calls:[{index:0,id:'stale',function:{name:access.name,arguments:'{"text":"stale"}'}}]});
  await page.getByText(/插件授权或依赖已变化/).first().waitFor();
  assert.equal(captured.length,5);
  assert.deepEqual(errors,[]);
  console.log('PASS — regrant does not reauthorize an old turn.');
} catch(error) {
  if(page&&!page.isClosed()) await shot('failure').catch(()=>{});
  throw error;
} finally {
  server.closeAllConnections();
  server.close();
  await desktop?.close().catch(()=>{});
  await fixture?.close();
  await rm(profile,{recursive:true,force:true,maxRetries:8,retryDelay:160});
}

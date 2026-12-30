// The packaged Windows build runs against a new offline profile. Intercept all clipboard writes.
import {strict as assert} from 'node:assert';
import {createRequire} from 'node:module';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {_electron} from 'playwright';
import offlineProfile from '../dist-fixtures/offline-profile.cjs';
import {DatabaseSync} from 'node:sqlite';

const project=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const profile=await mkdtemp(join(tmpdir(),'cb-clients-'));
const evidence=join(project,'release','qa','mcp-clients');
const exe=process.env.CONNBASE_TEST_EXE;
const executablePath=exe?resolve(exe):createRequire(import.meta.url)('electron');
const env={...process.env};
for(const key of Object.keys(env)){
  if(/^(CONNBASE_|NEXUS_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL)/i.test(key))delete env[key];
}
let desktop;
async function launch(){
  desktop=await _electron.launch({executablePath,cwd:project,env,timeout:35000,
    args:['--user-data-dir='+profile,...(exe?[]:[project])]});
  assert.equal(resolve(await desktop.evaluate(({app})=>app.getPath('userData'))),resolve(profile));
  await desktop.evaluate(({BrowserWindow})=>{
    globalThis.fetch=async()=>{throw Error('offline');};
    BrowserWindow.getAllWindows()[0].setSize(1024,660);
  });
  const page=await desktop.firstWindow({timeout:20000});
  page.setDefaultTimeout(9500);
  await page.context().setOffline(true);
  await page.locator('button[title^="MCP / CLI"]').waitFor();
  return page;
}
try{
  offlineProfile.createOfflineProfile(profile);
  await mkdir(evidence,{recursive:true});
  const page=await launch();
  const names=['开发库','报表库'];
  for(const name of names){
    const filePath=join(profile,name+'.sqlite');
    const db=new DatabaseSync(filePath);
    try{db.exec('CREATE TABLE items(id INTEGER PRIMARY KEY)');}finally{db.close();}
    await desktop.evaluate(({dialog},file)=>{
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});
    },resolve(process.argv[2] || join(project,'examples/optional/sqlite.cbp')));
    await page.evaluate(async({name,filePath})=>{
      const {tools,connections}=window.nexusApi;
      const id='drivers.sqlite';
      let plugins=await tools.list();
      if(!plugins.some(p=>p.id===id))plugins=await tools.install((await tools.preview()).token);
      const driver=plugins.find(p=>p.id===id);
      if(!driver?.enabled || !(await tools.verifyPackage(id,driver.version)).signed)throw Error('Missing signed driver');
      const now=new Date().toISOString();
      await connections.save({id:crypto.randomUUID(),type:'sqlite',env:'local',name,filePath,
        connectorId:id,connectorSource:'local',host:'localhost',port:0,readOnly:true,
        ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
        ssl:{enabled:false,rejectUnauthorized:true},createdAt:now,updatedAt:now});
    },{name,filePath});
  }
  await page.reload();
  await page.locator('button[title^="MCP / CLI"]').waitFor();
  const status=await page.evaluate(async()=>{
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copied=text;}}});
    return window.nexusApi.mcp.updateConfig({enabled:true,port:0});
  });
  assert.ok(status.running);
  await assert.rejects(page.evaluate(()=>window.nexusApi.mcp.updateConfig({clients:[]})));
  await assert.rejects(page.evaluate(()=>window.nexusApi.agent.saveConfig({mcpBridge:{clients:[]}})));
  const panel=page.getByRole('region',{name:'MCP 客户端'});
  const button=name=>panel.getByRole('button',{name,exact:true});
  const scope=panel.getByLabel('选择客户端');
  const name=panel.getByLabel('客户端名称');
  const open=async()=>{
    await page.locator('button[title^="MCP / CLI"]').click();
    await panel.waitFor();
  };
  const shot=async key=>{
    await panel.evaluate(el=>el.scrollIntoView({block:'center'}));
    assert.ok(await panel.evaluate(el=>[el,...el.querySelectorAll('fieldset')].every(e=>e.scrollWidth<=e.clientWidth+2)));
    await page.getByText(/^已复制(客户端配置|客户端令牌)$/).first().waitFor({state:'hidden'});
    await panel.screenshot({path:join(evidence,key+'.png'),scale:'css'});
  };
  const copied=async label=>{
    await page.evaluate(()=>{window.copied='';});
    await button(label).click();
    await page.waitForFunction(()=>!!window.copied);
    return page.evaluate(()=>window.copied);
  };
  const list={jsonrpc:'2.0',id:1,method:'tools/list'};
  const http=(endpoint,authorization,body=list)=>fetch(endpoint,{method:'POST',
    headers:{Authorization:authorization,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const tools=async config=>{
    const r=await http(config.url,config.headers.Authorization);
    assert.equal(r.status,200);
    return (await r.json()).result.tools.map(t=>t.name);
  };
  const connections=async config=>{
    const body={jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'list_connections',arguments:{}}};
    const r=await http(config.url,config.headers.Authorization,body);
    assert.equal(r.status,200);
    return JSON.parse((await r.json()).result.content[0].text).map(row=>row.name).sort();
  };
  await open();
  assert.equal(await panel.locator('input[type=checkbox]:checked').count(),0);
  await panel.getByLabel('开发库 · local',{exact:true}).check();
  const title='编辑器 · '+'连接权限'.repeat(10);
  await name.fill(title);
  await panel.getByLabel('插件工具发现方式').selectOption('lazy');
  await panel.getByLabel('list_connections',{exact:true}).check();
  await shot('light');
  await button('创建客户端').click();
  const a=JSON.parse(await copied('复制 HTTP 配置')).mcpServers.connbase;
  const stdio=JSON.parse(await copied('复制 stdio 配置')).mcpServers.connbase;
  assert.ok(a.headers.Authorization==='Bearer '+stdio.env.NEXUS_BRIDGE_TOKEN);
  assert.ok(!await page.evaluate(()=>/[a-f0-9]{64}/.test(document.body.innerText)));
  assert.equal(a.url,status.mcpEndpoint);
  assert.deepEqual(await tools(a),['list_connections']);
  assert.deepEqual(await connections(a),[names[0]]);
  assert.equal((await http(status.mcpEndpoint,'Bearer '+status.cliToken)).status,401);
  assert.deepEqual(stdio.args,[status.cliScriptPath,'mcp','--bridge-file',status.bridgeFilePath]);
  const output=execFileSync(process.execPath,stdio.args,{windowsHide:true,encoding:'utf8',env:{...env,...stdio.env},
    input:JSON.stringify(list)+'\n',timeout:15000,stdio:'pipe'});
  assert.deepEqual(JSON.parse(output).result.tools.map(t=>t.name),['list_connections']);
  console.log('PASS copied HTTP and stdio configurations, isolated CLI, IPC settings, no screen or system clipboard secrets');
  await button('完成').click();
  await scope.selectOption('');
  await name.fill('审阅助手');
  await button('创建客户端').click();
  const b=JSON.parse(await copied('复制 HTTP 配置')).mcpServers.connbase;
  assert.deepEqual(await tools(b),[]);
  await page.getByRole('button',{name:'关闭 AI 设置'}).click();
  await page.locator('button[title="切换深色主题"]').click();
  await open();
  await scope.selectOption({label:'审阅助手'});
  assert.equal(await button('复制 HTTP 配置').count(),0);
  await panel.getByLabel('全局允许的全部连接（含新增）').check();
  await panel.getByLabel('全部内置只读工具（含新增）').check();
  await button('保存权限').click();
  await button('重置令牌').waitFor();
  assert.ok((await tools(b)).length>1);
  assert.deepEqual(await connections(b),names.slice().sort());
  assert.deepEqual(await connections(a),[names[0]]);
  await scope.selectOption({label:title});
  await button('重置令牌').click();
  await page.waitForFunction(()=>document.activeElement?.textContent==='取消');
  await page.keyboard.press('Enter');
  await shot('dark');
  assert.deepEqual(await tools(a),['list_connections']);
  await button('重置令牌').click();
  await button('确认重置令牌').click();
  const rotated=JSON.parse(await copied('复制 HTTP 配置')).mcpServers.connbase;
  assert.deepEqual(await tools(rotated),['list_connections']);
  assert.equal((await http(a.url,a.headers.Authorization)).status,401);
  await button('完成').click();
  await button('撤销客户端').click();
  await button('确认撤销客户端').click();
  await page.waitForFunction(()=>document.querySelector('input[placeholder="例如 Cursor"]')?.value==='审阅助手');
  assert.equal((await http(rotated.url,rotated.headers.Authorization)).status,401);
  assert.ok((await tools(b)).length>1);
  console.log('PASS default deny, two clients, edit, cancel via keyboard, rotate, revoke, long names, small window, light and dark');
  await desktop.close();
  const reopened=await launch();
  const next=await reopened.evaluate(()=>window.nexusApi.mcp.getStatus());
  assert.ok(next.running);
  assert.deepEqual(await connections({...b,url:next.mcpEndpoint}),names.slice().sort());
  for(const old of [a,rotated])assert.equal((await http(next.mcpEndpoint,old.headers.Authorization)).status,401);
  console.log('PASS two SQLite profiles through UI with separate scopes, revoked and rotated tokens still rejected after restart');
}finally{
  await desktop?.close();
  await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:400});
}

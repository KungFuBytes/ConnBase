// Test a packaged desktop or development build with an offline, disposable user profile.
import {strict as assert} from 'node:assert';
import {createRequire} from 'node:module';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {_electron} from 'playwright';
import offlineProfile from '../dist-fixtures/offline-profile.cjs';
import {DatabaseSync} from 'node:sqlite';

const project=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const profile=await mkdtemp(join(tmpdir(),'cb-actions-'));
assert.ok(process.argv[2],'请提供带有 sql.stream-rows 和 sql.schema-session 的已签名 SQLite 插件路径');
const sqlite=resolve(process.argv[2]);
const exe=process.env.CONNBASE_TEST_EXE;
const executablePath=exe?resolve(exe):createRequire(import.meta.url)('electron');
const env={...process.env};
for(const key of Object.keys(env)){
  if(/^(CONNBASE_|NEXUS_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL)/i.test(key))delete env[key];
}
const id='example.bound-metrics';
let desktop,page;
const button=(name,root=page)=>root.getByRole('button',{name,exact:true});
const card=key=>page.locator('[data-plugin="'+key+'"]');
async function library(){
  await button('扩展中心').click();
  await page.getByRole('button',{name:/^已安装/}).click();
}
async function start(){
  desktop=await _electron.launch({executablePath,cwd:project,env,timeout:35000,
    args:['--user-data-dir='+profile,...(exe?[]:[project])]});
  assert.equal(resolve(await desktop.evaluate(({app})=>app.getPath('userData'))),resolve(profile));
  await desktop.evaluate(()=>{globalThis.fetch=async()=>{throw Error('offline');};});
  page=await desktop.firstWindow({timeout:20000});
  page.setDefaultTimeout(10000);
  await page.context().setOffline(true);
  await desktop.evaluate(({dialog})=>{
    // Accept only the next expected sandbox permission prompt.
    dialog.showMessageBox=async(...args)=>{
      const options=args.at(-1);
      if(options.title!=='ConnBase · 插件权限' || options.defaultId!==0 || options.cancelId!==0 ||
        !options.detail.includes('example.bound-metrics'))throw Error('Unexpected prompt');
      const response=globalThis.nextGrant??0;
      globalThis.nextGrant=0;
      return {response};
    };
  });
  await page.evaluate(async port=>{
    const agent=window.nexusApi.agent;
    await agent.saveProfile({id:'loopback',name:'本机测试',kind:'openai-compatible',
      model:'local-fixture',baseUrl:'http://127.0.0.1:'+port+'/v1'});
    await agent.saveConfig({activeProfileId:'loopback',offlineMode:true,schemaOnlyPrivacy:false});
  },server.address().port);
  await page.reload();
  await library();
  await desktop.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(1024,660));
}
const evidence=join(project,'release','qa','bound-actions');
const setPicker=file=>desktop.evaluate(({dialog},path)=>{
  dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]});
},file);
async function install(){
  await setPicker(join(project,'examples/sdk/bound-actions.cbp'));
  await button('导入本地插件').click();
  const preview=page.getByRole('dialog');
  await preview.getByText(id,{exact:true}).waitFor();
  const text=await preview.innerText();
  assert.match(text,/数值汇总/);
  assert.match(text,/超过阈值/);
  await preview.getByRole('checkbox').check();
  await button('确认安装',preview).click();
  await preview.waitFor({state:'hidden'});
  await card(id).waitFor();
}

const bodies=[];
const server=createServer(async(req,res)=>{
  if(req.url!=='/v1/chat/completions' || req.method!=='POST' || req.headers.authorization){
    res.writeHead(400).end();
    return;
  }
  const pieces=[];
  for await(const piece of req)pieces.push(piece);
  const body=JSON.parse(Buffer.concat(pieces).toString('utf8'));
  bodies.push(body);
  const actions=(body.tools??[]).filter(tool=>mine(tool.function));
  const delta=body.messages.at(-1).role==='user' && actions.length?{
    tool_calls:actions.map(({function:fn},index)=>({index,id:'job'+index,type:'function',
      function:{name:fn.name,arguments:'{}'}}))
  }:{content:'本机计算完成'};
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  res.end('data: '+JSON.stringify({choices:[{index:0,delta}]})+'\n\ndata: [DONE]\n\n');
});
const shot=name=>page.screenshot({path:join(evidence,name+'.png'),scale:'css'});

const approve=()=>desktop.evaluate(()=>{globalThis.nextGrant=1;});
const metrics=sum=>({type:'json',value:{count:2,sum}});
async function seed(name,prices){
  const filePath=join(profile,name+'.sqlite');
  const db=new DatabaseSync(filePath);
  try{
    db.exec('CREATE TABLE orders(id INTEGER PRIMARY KEY,price INTEGER NOT NULL,private_note TEXT)');
    const add=db.prepare('INSERT INTO orders(price,private_note) VALUES(?,?)');
    for(const value of prices)add.run(value,'never-send');
  }finally{db.close();}
  await setPicker(sqlite);
  return page.evaluate(async({name,filePath})=>{
    const {tools,connections}=window.nexusApi;
    const id='drivers.sqlite';
    let installed=await tools.list();
    if(!installed.some(t=>t.id===id && t.connector.profile.capabilities.includes('sql.schema-session')))
      installed=await tools.install((await tools.preview()).token);
    const driver=installed.find(t=>t.id===id);
    if(!driver?.enabled || !(await tools.verifyPackage(id,driver.version)).signed)throw Error('unsigned driver');
    const now=new Date().toISOString();
    const saved=await connections.save({
      id:crypto.randomUUID(),type:'sqlite',env:'local',name,filePath,connectorId:id,connectorSource:'local',
      host:'localhost',port:0,readOnly:true,ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
      ssl:{enabled:false,rejectUnauthorized:true},createdAt:now,updatedAt:now,
    });
    if((await connections.connect(saved.id)).status!=='connected')throw Error('Fixture login failed');
    return saved.id;
  },{name,filePath});
}
async function choose(connection){
  await page.getByLabel('样本 · 连接',{exact:true}).selectOption(connection);
  const field=page.getByLabel('样本 · 数据表',{exact:true});
  const option=field.locator('option').filter({hasText:'orders'});
  await option.waitFor({state:'attached'});
  await field.selectOption(await option.getAttribute('value'));
  await page.getByRole('checkbox',{name:'price',exact:true}).check();
  await approve();
  await button('授权样本').click();
  await button('撤销样本授权').waitFor();
}
async function allow(channel,action='数值汇总'){
  const label=channel+' · '+action;
  await approve();
  await button('授权 '+label).click();
  await button('已授权 '+label).waitFor();
}
const mine=t=>t.name.startsWith('cb_example_bound_');
async function ask(connectionId,sum){
  bodies.length=0;
  await page.evaluate(async connectionId=>{
    const agent=window.nexusApi.agent;
    const runId=crypto.randomUUID();
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>finish(Error('Model did not finish')),12000);
      function finish(error){clearTimeout(timer);off();error?reject(error):resolve();}
      const off=agent.onStream(e=>{
        if(e.runId!==runId)return;
        if(e.type==='error')finish(Error(e.message));
        if(e.type==='done')finish();
      });
      agent.run({runId,messages:[{role:'user',content:'计算合计'}],
        ...(connectionId?{context:{connectionId}}:{})}).catch(finish);
    });
  },connectionId);
  assert.equal(bodies.length,sum?2:1);
  const exposed=(bodies[0].tools??[]).map(t=>t.function).filter(mine);
  assert.equal(exposed.length,sum?1:0);
  if(sum){
    assert.match(exposed[0].name,/__summary_/);
    const results=bodies[1].messages.filter(m=>m.role==='tool').map(m=>JSON.parse(m.content));
    assert.deepEqual(results,[metrics(sum)]);
  }
  assert.doesNotMatch(JSON.stringify(bodies),/never-send|private_note|filePath/);
}

try{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  offlineProfile.createOfflineProfile(profile);
  await mkdir(evidence,{recursive:true});
  await start();
  await install();
  const first=await seed('样例甲',[10,20]);
  const second=await seed('样例乙',[41,60]);
  await page.reload();
  await button('工具箱').click();
  if(!await page.locator('#qs-select').count())await button('连接与独立工具').click();
  await page.locator('#qs-select').selectOption(id);
  const bridge = await page.evaluate(()=>window.nexusApi.mcp.updateConfig({enabled:true,port:0}));
  const {token:mcpToken}=await page.evaluate(()=>window.nexusApi.mcp.changeClient({kind:'create',
    policy:{name:'Test',connections:['*'],tools:['builtin:*','plugin:*'],discovery:'flat'}}));
  assert.ok(bridge.running && bridge.cliScriptPath);
  assert.equal(resolve(bridge.bridgeFilePath), resolve(profile, 'bridge.json'));
  const cli = (args, input='') => execFileSync(process.execPath,[bridge.cliScriptPath,...args,'--bridge-file',bridge.bridgeFilePath],
    {env:args[0]==='mcp'?{...env,NEXUS_BRIDGE_TOKEN:mcpToken}:env, windowsHide:true, input, encoding:'utf8', timeout:15000, stdio:'pipe'});
  const list = () => JSON.parse(cli(['plugin','list','--json']));
  let session;
  let nextId=0;
  const headers=()=>({Authorization:'Bearer '+mcpToken,'Content-Type':'application/json',
    ...(session?{'Mcp-Session-Id':session}:{})});
  const rpc = async(method,params) => {
    const reply=await fetch(bridge.mcpEndpoint,{method:'POST',headers:headers(),
      body:JSON.stringify({jsonrpc:'2.0',id:++nextId,method,params})});
    assert.equal(reply.status,200);
    if(method==='initialize'){
      session=reply.headers.get('Mcp-Session-Id');
      assert.ok(session);
    }
    return reply.json();
  };
  await rpc('initialize',{});
  const advertised=async()=>(await rpc('tools/list')).result.tools.filter(mine);
  const call=(tool,args={})=>rpc('tools/call',{name:tool.name,arguments:args});
  const result=value=>JSON.parse(value.result.content[0].text);
  const invoke=(target,args={})=>JSON.parse(cli(['plugin','run',id,'--action','summary',
    ...(target?['--target',target]:[]),'--stdin','--json'],JSON.stringify(args)));
  await choose(first);
  await button('授权 CLI · 数值汇总').click();
  await page.getByText(/已取消连接动作授权/).first().waitFor();
  assert.deepEqual(list(),[]);
  assert.deepEqual(await advertised(),[]);
  await allow('CLI');
  const [a]=list();
  assert.equal(a.action,'summary');
  assert.ok(a.target);
  assert.deepEqual(invoke(a.target),metrics(30));
  assert.throws(()=>invoke());
  assert.throws(()=>invoke(a.target,{connectionId:second}));
  assert.deepEqual(await advertised(),[]);
  await allow('MCP');
  await allow('MCP','超过阈值');
  await allow('AI');
  const [one,threshold]=await advertised();
  assert.match(one.name,/__summary_/);
  assert.match(threshold.name,/__above_/);
  assert.deepEqual(result(await call(one)),metrics(30));
  assert.equal((await call(one,{connectionId:second})).result.isError,true);
  const lines=[
    {jsonrpc:'2.0',id:1,method:'initialize',params:{}},
    {jsonrpc:'2.0',id:2,method:'tools/call',params:{name:threshold.name,arguments:{threshold:12}}},
    {jsonrpc:'2.0',id:3,method:'tools/call',params:{name:one.name,arguments:{}}},
    {jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:3}},
    {jsonrpc:'2.0',id:4,method:'ping'},
  ];
  const answers=cli(['mcp'],lines.map(m=>JSON.stringify(m)).join('\n')+'\n').trim().split(/\r?\n/).map(s=>JSON.parse(s));
  assert.deepEqual(answers.map(reply=>reply.id),[1,2,4]);
  const stdio=answers[1];
  assert.deepEqual(result(stdio),{type:'json',value:{count:1}});
  const area=page.getByRole('region',{name:'连接动作授权'});
  await area.scrollIntoViewIfNeeded();
  assert.ok(await area.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await shot('first');
  console.log('PASS explicit per-channel consent, no implicit or spoofed target, real CLI, MCP HTTP and stdio');
  await ask(first,30);
  await ask(second);
  await ask();
  await page.locator('button[title="切换深色主题"]').click();
  await choose(second);
  await allow('CLI');
  await allow('MCP');
  await allow('AI');
  assert.equal(list().length,2);
  const b=list().find(t=>t.target!==a.target);
  assert.deepEqual(invoke(b.target),metrics(101));
  assert.deepEqual(invoke(a.target),metrics(30));
  const two=(await advertised()).find(t=>t.name!==one.name && t.name.includes('__summary_'));
  assert.deepEqual(result(await call(two)),metrics(101));
  await ask(first,30);
  await ask(second,101);
  await area.scrollIntoViewIfNeeded();
  assert.ok(await area.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await shot('second');
  console.log('PASS two live SQLite targets for one role, loopback model sees only matching actions, none without a target');
  const scope=async ids=>{
    const status=await page.evaluate(allowedConnectionIds=>window.nexusApi.mcp.updateConfig({allowedConnectionIds}),ids);
    assert.ok(status.running);
    Object.assign(bridge,status);
    const old=await fetch(bridge.mcpEndpoint,{method:'POST',headers:headers(),
      body:JSON.stringify({jsonrpc:'2.0',method:'ping',id:++nextId})});
    assert.equal(old.status,404);
    session=undefined;
    await rpc('initialize',{});
  };
  await scope([first]);
  assert.deepEqual(list(),[a]);
  assert.throws(()=>invoke(b.target));
  assert.equal((await call(two)).error.code,-32601);
  assert.deepEqual(result(await call(one)),metrics(30));
  await scope([]);
  assert.deepEqual(invoke(b.target),metrics(101));
  const revoke=button('撤销 CLI · 数值汇总 · source · 样例甲');
  await revoke.focus();
  await page.keyboard.press('Enter');
  await revoke.waitFor({state:'hidden'});
  assert.throws(()=>invoke(a.target));
  assert.deepEqual(invoke(b.target),metrics(101));
  assert.deepEqual(result(await call(one)),metrics(30));
  await page.evaluate(async id=>{
    const {connections}=window.nexusApi;
    await connections.disconnect(id);
    if((await connections.connect(id)).status!=='connected')throw Error('Reconnect failed');
  },second);
  assert.throws(()=>invoke(b.target));
  assert.equal((await call(two)).error.code,-32601);
  await ask(second);
  assert.deepEqual(result(await call(one)),metrics(30));
  const privacy=schemaOnlyPrivacy=>page.evaluate(schemaOnlyPrivacy=>window.nexusApi.agent.saveConfig({schemaOnlyPrivacy}),schemaOnlyPrivacy);
  await privacy(true);
  await privacy(false);
  assert.deepEqual(await advertised(),[]);
  await ask(first);
  const logs=await page.evaluate(()=>window.nexusApi.agent.getAuditLogs());
  assert.ok(logs.some(log=>log.toolName==='[MCP] '+id+'/summary' && log.success && log.connectionId===first));
  assert.ok(logs.some(log=>log.toolName==='[CLI] '+id+'/summary' && !log.success));
  assert.doesNotMatch(JSON.stringify(logs),/never-send|private_note|threshold|price/);
  console.log('PASS allowlist filter, keyboard revoke, disconnect, reconnect, privacy reset, redacted audit');
  const goodbye=await fetch(bridge.mcpEndpoint,{method:'DELETE',headers:headers()});
  assert.equal(goodbye.status,204);
  console.log('PASS HTTP session refresh and teardown, stdio queue cancellation leaves a live bridge');
}catch(error){
  if(page&&!page.isClosed())console.error('shell',(await page.locator('body').innerText()).slice(-460));
  throw error;
}finally{
  await desktop?.close();
  server.closeAllConnections();
  server.close();
  await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:400});
}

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

const project=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const profile=await mkdtemp(join(tmpdir(),'cb-actions-'));
const exe=process.env.CONNBASE_TEST_EXE;
const executablePath=exe?resolve(exe):createRequire(import.meta.url)('electron');
const env={...process.env};
for(const key of Object.keys(env)){
  if(/^(CONNBASE_|NEXUS_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL)/i.test(key))delete env[key];
}
const id='example.batch-stat';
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
        !options.detail.includes('example.batch-stat'))throw Error('Unexpected prompt');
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
const evidence=join(project,'release','qa','actions');
const setPicker=file=>desktop.evaluate(({dialog},path)=>{
  dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]});
},file);
async function install(){
  await setPicker(join(project,'examples/sdk/actions.cbp'));
  await button('导入本地插件').click();
  const preview=page.getByRole('dialog');
  await preview.getByText(id,{exact:true}).waitFor();
  const text=await preview.innerText();
  assert.match(text,/汇总样本/);
  assert.match(text,/筛选超限值/);
  await preview.getByRole('checkbox').check();
  await button('确认安装',preview).click();
  await preview.waitFor({state:'hidden'});
  await card(id).waitFor();
}

const input={samples:[10,15,20,35],unit:'ms'};
const limit={samples:[1,2,3,4],rule:{operator:'gte',threshold:3}};
const summaryResult={type:'json',value:{count:4,average:20,max:35,unit:'ms'}};
const exceedResult={type:'json',value:[3,4]};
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
  const actions=body.tools.filter(tool=>tool.function.name.startsWith('cb_example_batch_stat__'));
  const delta=body.messages.at(-1).role==='user' && actions.length?{
    tool_calls:actions.map(({function:fn},index)=>({index,id:'job'+index,type:'function',
      function:{name:fn.name,arguments:JSON.stringify(fn.name.includes('__summary_')?input:limit)}}))
  }:{content:'本机计算完成'};
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  res.end('data: '+JSON.stringify({choices:[{index:0,delta}]})+'\n\ndata: [DONE]\n\n');
});
const dialog=()=>page.getByRole('dialog',{name:'调用权限',exact:true});
const access=async(name,allowed)=>{
  if(allowed)await desktop.evaluate(()=>{globalThis.nextGrant=1;});
  await button((allowed?'授权 ':'撤销 ')+name,dialog()).click();
  await button((allowed?'撤销 ':'授权 ')+name,dialog()).waitFor();
};
const shot=name=>page.screenshot({path:join(evidence,name+'.png'),scale:'css'});
const ai='AI · 汇总样本 · summary',mcp='MCP · 汇总样本 · summary',command='CLI · 汇总样本 · summary';
const second='筛选超限值 · exceed';
try{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  offlineProfile.createOfflineProfile(profile);
  await mkdir(evidence,{recursive:true});
  await start();
  await install();
  const bridge = await page.evaluate(()=>window.nexusApi.mcp.updateConfig({enabled:true,port:0}));
  const {token:mcpToken}=await page.evaluate(()=>window.nexusApi.mcp.changeClient({kind:'create',
    policy:{name:'Test',connections:['*'],tools:['builtin:*','plugin:*'],discovery:'flat'}}));
  assert.ok(bridge.running && bridge.cliScriptPath);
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
  await button('调用权限',card(id)).click();
  assert.equal(await dialog().getByRole('button',{name:/^授权 /}).count(),6);
  await button('授权 '+ai,dialog()).click();
  await button('授权 '+ai,dialog()).waitFor();
  assert.deepEqual(list(),[]);
  assert.equal((await rpc('tools/list')).result.tools.length,bridge.exposedToolCount);
  await access(command,true);
  await access(mcp,true);
  await access('MCP · '+second,true);
  await shot('grants');
  const advertised=async()=>(await rpc('tools/list')).result.tools.filter(t=>t.name.startsWith('cb_example_batch_stat__'));
  const [summary,exceed]=await advertised();
  assert.match(summary.name,/__summary_/);
  assert.match(exceed.name,/__exceed_/);
  const [item]=list();
  assert.equal(item.action,'summary');
  assert.deepEqual(item.inputSchema,summary.inputSchema);
  assert.equal(list().length,1);
  const invoke=(args,value)=>JSON.parse(cli(['plugin','run',id,...args,'--json'],value));
  assert.deepEqual(invoke(['--action','summary','--stdin'],JSON.stringify(input)),summaryResult);
  assert.deepEqual(invoke(['--action','summary','--args',JSON.stringify(input)]),summaryResult);
  const bad=(args,value)=>assert.throws(()=>invoke(args,value));
  bad(['--action','exceed','--stdin'],JSON.stringify(limit));
  bad(['--action','summary','--stdin'],'not-json');
  bad(['--action','summary','--stdin'],JSON.stringify({...input,unit:'minutes'}));
  bad(['--action','summary','--stdin','--args','{}'],'{}');
  bad(['--text','no implicit entry']);
  const call=async(tool,args)=>rpc('tools/call',{name:tool.name,arguments:args});
  const result=value=>JSON.parse(value.result.content[0].text);
  assert.deepEqual(result(await call(summary,input)),summaryResult);
  assert.deepEqual(result(await call(exceed,limit)),exceedResult);
  assert.equal((await call(exceed,{...limit,rule:{threshold:1}})).result.isError,true);
  assert.equal((await call(summary,{...input,connectionId:'not-a-target'})).result.isError,true);
  const stdio=JSON.parse(cli(['mcp'],JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',
    params:{name:exceed.name,arguments:limit}})+'\n'));
  assert.deepEqual(result(stdio),exceedResult);
  console.log('PASS two named actions, separate permissions, CLI JSON and stdin, MCP HTTP and stdio, no implicit text entry');
  await access(mcp,false);
  assert.equal((await call(summary,input)).error.code,-32601);
  assert.deepEqual(result(await call(exceed,limit)),exceedResult);
  assert.deepEqual(invoke(['--action','summary','--stdin'],JSON.stringify(input)),summaryResult);
  await access(ai,true);
  await access('AI · '+second,true);
  await dialog().getByText('查看参数',{exact:true}).first().click();
  assert.equal(await dialog().evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
  await shot('schema');
  await button('完成',dialog()).click();
  await page.locator('button[title="切换深色主题"]').click();
  await page.keyboard.press('Control+l');
  const chat=page.getByRole('region',{name:'ConnBase AI',exact:true});
  await chat.getByLabel('消息草稿').fill('统计样本并筛选超限值');
  await button('发送',chat).click();
  await chat.getByText('本机计算完成',{exact:true}).waitFor();
  assert.equal(bodies.length,2);
  const exposed=bodies[0].tools.filter(t=>t.function.name.startsWith('cb_example_batch_stat__'));
  assert.deepEqual(exposed.map(t=>t.function.name),[summary.name,exceed.name]);
  assert.deepEqual(exposed.map(t=>t.function.parameters),[summary.inputSchema,exceed.inputSchema]);
  const results=bodies[1].messages.filter(m=>m.role==='tool').map(m=>JSON.parse(m.content));
  assert.deepEqual(results,[summaryResult,exceedResult]);
  await shot('ai');
  console.log('PASS MCP revocation preserves CLI and other action, model calls both QuickJS actions with the same schemas');
  const logs=await page.evaluate(()=>window.nexusApi.agent.getAuditLogs());
  assert.ok(logs.some(log=>log.toolName==='[MCP] '+id+'/exceed' && log.success));
  assert.ok(logs.some(log=>log.toolName==='[CLI] '+id+'/summary' && !log.success));
  assert.doesNotMatch(JSON.stringify(logs),/not-a-target|samples|threshold/);
  await page.evaluate(key=>window.nexusApi.plugins.setAccess(key,'ai:action:summary',false),id);
  await page.evaluate(()=>window.nexusApi.mcp.updateConfig({enabled:false}));
  await desktop.close();
  await start();
  const state=await page.evaluate(key=>window.nexusApi.plugins.getAccess(key),id);
  for(const [route,value] of Object.entries({'ai:action:summary':false,'ai:action:exceed':true,
    'cli:action:summary':true,'cli:action:exceed':false,'mcp:action:summary':false,'mcp:action:exceed':true})){
    assert.equal(state[route],value);
  }
  console.log('PASS audit metadata, no arguments or output logged, all six action grants checked after restart');
}catch(error){
  if(page&&!page.isClosed())console.error('shell',(await page.locator('body').innerText()).slice(-460));
  throw error;
}finally{
  await desktop?.close();
  server.closeAllConnections();
  server.close();
  await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:400});
}

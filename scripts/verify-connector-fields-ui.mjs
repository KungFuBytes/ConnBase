// Run after pnpm build. Compile an isolated test host with a disposable signing identity.
// No signing key is read from the machine or written to the project. The normal build is untouched.
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign,randomUUID} from 'node:crypto';
import {cp,mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {_electron} from 'playwright';
import {inputForm,inputDriver,verifyConnectionInput} from './verify-connection-input-ui.mjs';

const root=resolve(fileURLToPath(new URL('../',import.meta.url)));
const base=await realpath(tmpdir());
const dir=await mkdtemp(join(base,'connbase-forms-'));
const profile=join(dir,'profile');
const cert=join(dir,'本机专用 测试.CRT');
const appDir=join(dir,'app'),out=join(appDir,'dist-electron');
const require=createRequire(import.meta.url);
const env={...process.env};
for(const name of Object.keys(env))if(/^(?:CONNBASE_|NEXUS_|DEEPSEEK_|ELECTRON_RUN_AS_NODE|VITE_|NODE_OPTIONS)/i.test(name))delete env[name];
const {privateKey,publicKey}=generateKeyPairSync('ed25519');
const trust=publicKey.export({type:'spki',format:'pem'});
const marker=randomUUID(),replacement=randomUUID();
// A real loopback listener checks the exact synthetic token on every test and reconnect.
// Never include either value in the connector package or test output.
let expected,accepted=0;
const refreshRequests=[];
const server=createServer(socket=>{
  let request='';
  socket.setTimeout(5000,()=>socket.destroy());
  socket.on('error',()=>socket.destroy());
  socket.on('data',chunk=>{
    request+=chunk.toString();
    if(request.length>300)return socket.destroy();
    if(!request.endsWith('\n'))return;
    if(request===JSON.stringify(['read',expected?'edit':'create',expected??null])+'\n') {
      refreshRequests.push(expected?'edit':'create');
      socket.end(JSON.stringify({tenant:'north',limit:8}));
    } else if(request===JSON.stringify(['north','east',8,expected??null])+'\n') {
      accepted++;
      socket.end('OK');
    } else socket.end('NO');
  });
});
const errors=[];
let desktop,page;
const source=String.raw`
  const assert=require('node:assert/strict');
  exports.runFormAction=async({id,mode,config,host,port,tunneled},signal)=>{
    assert.equal(config.savedSecrets,undefined);
    assert.equal(config.type,'formcloud');
    assert.equal(tunneled,false);
    assert.equal(host,'127.0.0.1');
    if(id==='leak')return {success:true,message:config.driverSecrets.token,fieldValues:{limit:4}};
    if(id==='late' || id==='short'){
      await new Promise(resolve=>setTimeout(resolve,1400));
      return {success:true,message:'过期参数',fieldValues:{limit:9}};
    }
    if(id==='verify')return {success:true,message:'操作完成'};
    assert.equal(id,mode==='create'?'discover':'refresh');
    const fieldValues=await new Promise((resolve,reject)=>{
      const socket=require('node:net').createConnection({host,port,signal});
      let reply='';
      socket.setTimeout(5000,()=>socket.destroy(Error('test timeout')));
      socket.once('error',reject);
      socket.once('connect',()=>socket.write(JSON.stringify(['read',mode,config.driverSecrets?.token??null])+'\n'));
      socket.on('data',chunk=>{reply+=chunk.toString();});
      socket.once('end',()=>{try{resolve(JSON.parse(reply));}catch{reject(Error('no response'));}});
    });
    return {success:true,message:'已读取服务参数',fieldValues};
  };
  exports.createAdapter=config=>{
    assert.ok(!config.savedSecrets);
    if(config.type==='formcloud'){
      const values=config.driverOptions;
      if(values.tenant==='diagnostic-fixture')throw Error('diagnostic-fixture '+config.driverSecrets.token);
      assert.equal(values.tenant,'north');
      assert.equal(values.limit,8);
      assert.equal(values.region,'east');
      if(values.auth){
        assert.match(config.driverSecrets?.token,/^[a-f0-9-]{36}$/);
        assert.deepEqual(Object.keys(config.driverSecrets),['token']);
      } else assert.equal(config.driverSecrets,undefined);
    } else {
      assert.deepEqual(config.driverOptions,{mode:'trim',note:'one\ntwo'});
      assert.deepEqual(Object.keys(config.driverSecrets),['cert']);
      assert.equal(require('node:fs').readFileSync(config.driverSecrets.cert,'utf8'),'connector-file-fixture');
    }
    return {kind:'sql',async connect(){
      if(config.type!=='formcloud')return;
      assert.equal(config.host,'127.0.0.1');
      const {tenant,region,limit}=config.driverOptions;
      await new Promise((resolve,reject)=>{
        const socket=require('node:net').createConnection({host:config.host,port:config.port});
        let result='';
        socket.setTimeout(5000,()=>socket.destroy(Error('test timeout')));
        socket.once('error',reject);
        socket.once('connect',()=>socket.write(JSON.stringify([tenant,region,limit,config.driverSecrets?.token??null])+'\n'));
        socket.on('data',chunk=>{result+=chunk.toString();});
        socket.once('end',()=>result==='OK'?resolve():reject(Error('test service refused connection')));
      });
    },async disconnect(){},
      async ping(){return {latencyMs:1,version:config.driverSecrets?.token||'checked'}}};
  };
`;
const forms=[
  {driver:'formcloud',name:'区域服务',actions:[
    {id:'discover',label:'预取参数',when:'create',writes:['tenant','limit'],requiresValidForm:false},
    {id:'refresh',label:'刷新参数',when:'edit',writes:['tenant','limit']},
    {id:'leak',label:'检查回显',writes:['limit']},
    {id:'late',label:'延迟刷新',requiresValidForm:false,writes:['limit']},
    {id:'short',label:'超时刷新',requiresValidForm:false,timeoutMs:80,writes:['limit']},
    {id:'verify',label:'核验授权',variant:'danger',writes:[]},
  ],fields:[
    {type:'select',key:'region',label:'接入区域',options:[{label:'华东',value:'east'},{label:'华西',value:'west'}],default:'east'},
    {type:'boolean',key:'auth',label:'令牌认证',default:true},
    {type:'number',key:'limit',label:'批量上限',min:1,max:10,default:8},
    {type:'text',key:'tenant',label:'租户代号',requiredWhen:{field:'auth',oneOf:[true]}},
    {type:'password',key:'token',label:'服务令牌',required:true,visibleWhen:{field:'auth',oneOf:[true]}},
    {type:'text',key:'route',label:'路由',default:'local',visibleWhen:{field:'auth',oneOf:[true]}},
    {type:'password',key:'routeKey',label:'路由口令',required:true,visibleWhen:{not:{field:'route',oneOf:['local']}}},
  ]},
  {driver:'formfile',name:'本地样例',fields:[
    {type:'radio',key:'mode',label:'处理模式',required:true,options:[{label:'保留',value:'keep'},{label:'去空格',value:'trim'}]},
    {type:'textarea',key:'note',label:'多行说明',description:'仅用于当前连接'},
    {type:'file',key:'cert',label:'身份凭证',accept:['.pem','.crt'],required:true,visibleWhen:{field:'mode',oneOf:['trim']}},
  ]},
];

async function host() {
  await mkdir(out,{recursive:true});
  await mkdir(profile);
  await writeFile(join(appDir,'package.json'),JSON.stringify({name:'connbase-form-check',main:'dist-electron/main.cjs',version:'2.0.0-beta.4'}));
  await cp(join(root,'dist'),join(appDir,'dist'),{recursive:true});
  for(const file of ['preload.cjs','panel-preload.cjs','sandbox.cjs'])await cp(join(root,'dist-electron',file),join(out,file));
  await build({absWorkingDir:root,entryPoints:{main:'src/main/index.ts',pack:'src/main/tools/buildPackage.ts'},
    bundle:true,platform:'node',target:'node22',format:'cjs',outdir:out,outExtension:{'.js':'.cjs'},
    define:{__CONNBASE_UPDATE_ORIGIN__:'""',__CONNBASE_DIAGNOSTICS_ORIGIN__:'""'},external:['electron'],
    plugins:[{name:'temporary-test-identity',setup(builder){
      builder.onLoad({filter:/[\\/]driverTrust\.ts$/},()=>({loader:'ts',contents:'export const DRIVER_PUBLIC_KEY = '+JSON.stringify(trust)}));
    }}]});
  const {buildToolPackage}=require(join(out,'pack.cjs'));
  for(const {driver,name,fields,actions,capabilities=[]} of [...forms,inputForm]) {
    const file=driver==='formfile';
    const manifest={schemaVersion:'1.3',minAppVersion:'2.0.0-beta.4',kind:'connector',id:'drivers.'+driver,
      version:'1.0.0',name,author:'Local QA',description:'临时表单验证',targets:[],permissions:[],
      extension:{ai:false,ui:false,runtime:{type:'connector',driver,defaultPort:file?0:8100,
        profile:{kind:'sql',transport:file?'file':'tcp',accentColor:'#347BAA',capabilities,fields,actions}}}};
    const code=driver===inputForm.driver?inputDriver:source;
    const bytes=buildToolPackage(Buffer.from(JSON.stringify(manifest)),Buffer.from(code),undefined,data=>sign(null,data,privateKey));
    await writeFile(join(dir,driver+'.cbp'),bytes);
    if(driver==='formcloud') {
      const update=structuredClone(manifest);
      update.version='1.1.0';
      const next=update.extension.runtime.profile.fields;
      next.push({key:'extra',label:'备用口令',type:'password'});
      update.extension.runtime.profile.actions[0].writes.push('route');
      update.extension.runtime.profile.actions.push({id:'check',label:'核对区域',writes:[]});
      const snapshot=()=>buildToolPackage(Buffer.from(JSON.stringify(update)),Buffer.from(source),undefined,data=>sign(null,data,privateKey));
      await writeFile(join(dir,'added.cbp'),snapshot());
      next[0]={key:'region',label:'接入区域',type:'password'};
      await writeFile(join(dir,'reclassified.cbp'),snapshot());
    }
  }
}
async function start(){
  desktop=await _electron.launch({executablePath:require('electron'),env,cwd:appDir,timeout:45000,
    args:['--user-data-dir='+profile,'--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND',appDir]});
  assert.equal(await realpath(await desktop.evaluate(({app})=>app.getPath('userData'))),profile);
  page=await desktop.firstWindow({timeout:30000});
  page.on('console',line=>{
    if(line.text().includes(marker)||line.text().includes(replacement)||line.text().includes(basename(cert)))
      errors.push('unexpected credential in renderer log');
  });
  page.on('pageerror',e=>errors.push(e.message));
  await page.context().setOffline(true);
  page.setDefaultTimeout(15000);
  await page.getByText('连接工作台',{exact:true}).waitFor();
}
async function selectPackage(driver){
  await desktop.evaluate(({dialog},file)=>{
    const open=dialog.showOpenDialog;
    dialog.showOpenDialog=async()=>{dialog.showOpenDialog=open;return {canceled:false,filePaths:[file]};};
  },join(dir,driver+'.cbp'));
}
async function install(driver){
  await selectPackage(driver);
  if(driver==='formcloud'){
    await page.getByRole('button',{name:'导入连接器',exact:true}).click();
    await dialog().getByText('加密凭据',{exact:true}).first().waitFor();
    assert.match(await dialog().innerText(),/服务令牌 · token/);
    assert.match(await dialog().innerText(),/预取参数 · 新建 · 可更新 租户代号、批量上限/);
    await dialog().getByRole('checkbox').check();
    await button('确认安装').click();
    await dialog().waitFor({state:'hidden'});
    assert.ok(await page.evaluate(async()=>(await window.nexusApi.tools.verifyPackage('drivers.formcloud','1.0.0')).signed));
    return;
  }
  const signed=await page.evaluate(async()=>{
    const api=window.nexusApi.tools;
    const {tool,token}=await api.preview();
    if(tool.id==='drivers.formfile' && !tool.connector.profile.fields.some(f=>f.type==='file' && f.key==='cert'))
      throw Error('missing file field');
    await api.install(token);
    return (await api.verifyPackage(tool.id,tool.version)).signed;
  });
  assert.equal(signed,true);
}
async function verifyPrivacy(config){
  const file=join(dir,'export.json');
  await desktop.evaluate(({dialog},filePath)=>{
    const save=dialog.showSaveDialog;
    dialog.showSaveDialog=async()=>{dialog.showSaveDialog=save;return {canceled:false,filePath};};
  },file);
  const receipt=await page.evaluate(()=>window.nexusApi.connections.exportConfigs());
  assert.equal(receipt.success,true);
  const wire=await readFile(file,'utf8');
  assert.equal(JSON.parse(wire).connections.length,1);
  assert.ok(!wire.includes(marker) && !/driverOptions|driverSecrets|driver\.token|savedSecrets|north/.test(wire));
  console.log('PASS actual connection export omits driver parameters, flags and token');
  // Only test local capture. Never enable a reporter that has a network destination.
  const state=await page.evaluate(()=>window.nexusApi.diagnostics.state());
  if(state.destination)return;
  const result=await page.evaluate(async({config,token})=>{
    const {connections,diagnostics}=window.nexusApi;
    await diagnostics.configure(true);
    return connections.test({...config,savedSecrets:undefined,driverSecrets:{token},
      driverOptions:{...config.driverOptions,tenant:'diagnostic-fixture'}});
  },{config,token:marker});
  assert.equal(result.success,false);
  const log=await readFile(join(profile,'diagnostics.json'),'utf8');
  const {rows,destination}=JSON.parse(log);
  assert.equal(destination,'');
  assert.ok(rows.some(row=>row.body.code==='driver_failed' && row.body.pluginId==='drivers.formcloud'));
  assert.ok(![log,JSON.stringify(result)].some(text=>text.includes(marker)||text.includes('diagnostic-fixture')));
  await page.evaluate(()=>window.nexusApi.diagnostics.configure(false));
  console.log('PASS captured simulated driver failure in offline diagnostics without its message, settings or token');
}
const dialog=()=>page.getByRole('dialog');
const get=label=>dialog().getByLabel(label,{exact:true});
const button=name=>dialog().getByRole('button',{name,exact:true});
const create=driver=>page.locator('.cb-engines [data-connector="drivers.'+driver+'"]').click();
const edit=()=>page.locator('.cb-saved').getByRole('button',{name:'编辑连接 云端测试',exact:true}).click();
const saved=()=>page.evaluate(async()=>(await window.nexusApi.connections.list()).connections);
async function chooseCert(path){
  await desktop.evaluate(({dialog},file)=>{
    const open=dialog.showOpenDialog;
    dialog.showOpenDialog=async(...args)=>{
      dialog.showOpenDialog=open;
      const options=args.at(-1);
      if(options.properties.join(',')!=='openFile'||options.filters[0].extensions.join(',')!=='pem,crt'||
        options.defaultPath!==undefined||!options.title.includes('身份凭证'))throw Error('incorrect file dialog');
      return {canceled:!file,filePaths:file?[file]:[]};
    };
  },path);
  const browse=button('选择身份凭证文件');
  await browse.focus();
  await browse.press('Enter');
  await page.waitForFunction(()=>!document.querySelector('[aria-label="选择身份凭证文件"]').disabled);
}
async function save() {
  await button('仅保存').click();
  await dialog().waitFor({state:'hidden'});
}
async function test(){
  await button('测试连接').click();
  await dialog().getByText(/测试通过|连接成功|测试成功/).first().waitFor();
  const content=await dialog().innerText();
  assert.ok(!content.includes(marker)&&!content.includes(replacement));
  assert.ok(await dialog().locator('.cbui-dialog-body').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
}
try{
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  await host();
  await start();
  assert.deepEqual(await saved(),[]);
  for(const f of forms)await install(f.driver);
  await selectPackage('added');
  const changes=await page.evaluate(async()=>(await window.nexusApi.tools.preview()).warning);
  assert.match(changes,/备用口令（凭据）/);
  assert.match(changes,/新增或变更连接器操作 预取参数、核对区域/);
  await selectPackage('reclassified');
  await assert.rejects(page.evaluate(()=>window.nexusApi.tools.preview()),/连接器字段类型/);
  console.log('PASS field disclosure, update notice and refusal of signed type changes');
  await page.reload();
  await create('formcloud');
  await get('连接名称').fill('云端测试');
  await get('端口').fill(String(server.address().port));
  assert.equal(await get('接入区域').inputValue(),'east');
  assert.equal(await get('令牌认证').inputValue(),'true');
  assert.equal(await get('批量上限').inputValue(),'8');
  assert.ok(await button('仅保存').isDisabled());
  assert.equal(await button('刷新参数').count(),0);
  assert.ok(await button('检查回显').isDisabled());
  await button('延迟刷新').click();
  await button('取消操作').click();
  await dialog().getByText(/已取消操作/).waitFor();
  await button('超时刷新').click();
  await dialog().getByText(/连接器操作超时/).waitFor();
  await button('延迟刷新').click();
  await get('选择连接器').selectOption('drivers.formfile');
  await get('选择连接器').selectOption('drivers.formcloud');
  await get('端口').fill(String(server.address().port));
  await page.waitForTimeout(1600);
  assert.equal(await dialog().getByText('过期参数').count(),0);
  assert.equal(await button('应用到表单').count(),0);
  assert.equal(await get('批量上限').inputValue(),'8');
  console.log('PASS cancel, timeout and switching providers discard late results');
  await get('批量上限').fill('5');
  await button('预取参数').press('Enter');
  await dialog().getByText('新值 north',{exact:true}).waitFor();
  assert.equal(await get('批量上限').inputValue(),'5');
  assert.equal(await get('租户代号（必填）').inputValue(),'');
  await button('放弃更改').click();
  assert.equal(await get('批量上限').inputValue(),'5');
  await button('预取参数').click();
  await button('应用到表单').click();
  assert.equal(await get('批量上限').inputValue(),'8');
  assert.equal(await get('租户代号（必填）').inputValue(),'north');
  assert.deepEqual(await saved(),[]);
  console.log('PASS create-only action, partial form, loopback response, review, discard and apply without saving');
  const token=()=>get('服务令牌（必填）');
  await token().fill(marker);
  assert.equal(await token().getAttribute('type'),'password');
  await button('检查回显').click();
  await dialog().getByText(/连接器操作未完成/).waitFor();
  assert.ok(!(await dialog().innerText()).includes(marker));
  assert.equal(await button('应用到表单').count(),0);
  await get('批量上限').fill('11');
  assert.ok(await button('测试连接').isDisabled());
  assert.match(await dialog().innerText(),/1 至 10/);
  await get('批量上限').fill('8');
  const routeKey=()=>get('路由口令（必填）');
  assert.equal(await routeKey().count(),0);
  await get('路由').fill('external');
  await routeKey().waitFor();
  assert.ok(await button('仅保存').isDisabled());
  await get('令牌认证').selectOption('false');
  assert.equal(await token().count(),0);
  assert.equal(await get('路由').count(),0);
  assert.equal(await routeKey().count(),0);
  await test();
  await get('令牌认证').selectOption('true');
  await routeKey().waitFor();
  await get('路由').fill('local');
  assert.equal(await routeKey().count(),0);
  console.log('PASS negating a hidden routing field cannot reveal a dependent credential');
  assert.equal(await token().inputValue(),marker);
  expected=marker;
  await test();
  await save();
  const [first]=await saved();
  assert.deepEqual(first.savedSecrets,['driver.token']);
  assert.equal(first.driverSecrets,undefined);
  assert.ok(!JSON.stringify(first).includes(marker));
  await verifyPrivacy(first);
  console.log('PASS two signed packages installed, defaults, required fields, typed bounds, hidden secrets and scoped ping');
  await desktop.close();desktop=undefined;
  await start();
  const reconnect=async()=>{
    const state=await page.evaluate(async id=>{
      const api=window.nexusApi.connections;
      const result=await api.connect(id);
      if(result.status==='connected')await api.disconnect(id);
      return result;
    },first.id);
    assert.equal(state.status,'connected');
    assert.equal(state.serverVersion,expected?undefined:'checked');
  };
  await reconnect();
  await edit();
  const beforeRefresh=await saved();
  assert.deepEqual(beforeRefresh,JSON.parse(JSON.stringify([first])));
  assert.equal(await token().inputValue(),'');
  await button('清除已保存的服务令牌').waitFor();
  assert.equal(await button('预取参数').count(),0);
  await button('刷新参数').click();
  await button('应用到表单').waitFor();
  assert.ok(await button('仅保存').isDisabled());
  assert.ok(!(await dialog().innerText()).includes(marker));
  await button('放弃更改').click();
  assert.deepEqual(refreshRequests,['create','create','edit']);
  for(const response of [0,1]){
    await desktop.evaluate(({dialog},response)=>{
      const show=dialog.showMessageBox;
      dialog.showMessageBox=async(...args)=>{
        dialog.showMessageBox=show;
        if(!args.at(-1).message.includes('核验授权'))throw Error('missing action label');
        return {response};
      };
    },response);
    await button('核验授权').click();
    await dialog().getByText(response?/^操作完成$/:/连接器操作已取消/).waitFor();
  }
  assert.deepEqual(await saved(),beforeRefresh);
  console.log('PASS edit-only refresh with vaulted credentials, credential echo rejected, native deny and allow');
  await test();
  await get('接入区域').selectOption('west');
  assert.ok(await button('仅保存').isDisabled());
  await dialog().getByText(/连接目标或认证设置已变更/).first().waitFor();
  await get('接入区域').selectOption('east');
  await button('清除已保存的服务令牌').click();
  assert.ok(await button('仅保存').isDisabled());
  await button('恢复已保存的服务令牌').click();
  await token().fill(replacement);
  expected=replacement;
  await test();
  await save();
  await reconnect();
  const [current]=await saved();
  const blocked=await page.evaluate(async c=>{
    const api=window.nexusApi.connections;
    const changes=[{driverOptions:{...c.driverOptions,region:'west'}},{driverOptions:{...c.driverOptions,token:'bad'}},
      {driverOptions:{...c.driverOptions,auth:false}},{driverSecrets:{unknown:'bad'}}];
    for(const patch of changes)for(const call of [api.test,api.save]){
      try {await call({...c,...patch});return false;}catch{}
    }
    return true;
  },current);
  assert.ok(blocked);
  assert.deepEqual(await saved(),[current]);
  console.log('PASS restart, edit without revealing saved value, replace, restore, changed target and forged IPC rejected');
  await edit();
  await get('令牌认证').selectOption('false');
  await dialog().getByText(/保存后将清除服务令牌/).waitFor();
  await save();
  expected=undefined;
  await reconnect();
  assert.equal(accepted,7);
  console.log('PASS loopback endpoint verified seven real requests across saves, restart, replacement and deletion');
  assert.equal((await saved())[0].savedSecrets,undefined);
  await create('formfile');
  await page.setViewportSize({width:800,height:620});
  await get('连接名称').fill('本地测试');
  await dialog().getByPlaceholder(/:memory:/).fill(':memory:');
  assert.equal(await get('接入区域').count(),0);
  assert.equal(await button('选择身份凭证文件').count(),0);
  await dialog().getByRole('radio',{name:'去空格'}).check();
  await get('多行说明').fill('one\ntwo');
  const fileInput=()=>get('身份凭证（必填）');
  assert.ok(await button('仅保存').isDisabled());
  assert.ok(await fileInput().evaluate(input=>input.readOnly));
  await chooseCert(join(dir,'wrong.txt'));
  assert.ok(await button('测试连接').isDisabled());
  await writeFile(cert,'connector-file-fixture');
  await chooseCert(cert);
  assert.equal(await fileInput().inputValue(),basename(cert));
  await chooseCert(null);
  assert.equal(await fileInput().inputValue(),basename(cert));
  await button('清除身份凭证文件').click();
  assert.ok(await button('仅保存').isDisabled());
  await chooseCert(cert);
  await test();
  await save();
  const both=await saved();
  assert.equal(both.length,2);
  assert.deepEqual(both[1].driverOptions,{mode:'trim',note:'one\ntwo'});
  assert.deepEqual(both[1].savedSecrets,['driver.cert']);
  assert.ok(!JSON.stringify(both).includes(basename(cert)));
  console.log('PASS file selection via keyboard, extension filter, cancel, clear, encrypted path and signed connector read');
  await desktop.close();desktop=undefined;
  await start();
  await page.locator('.cb-saved').getByRole('button',{name:'编辑连接 本地测试',exact:true}).click();
  assert.equal(await fileInput().inputValue(),'');
  await test();
  await button('清除身份凭证文件').click();
  assert.ok(await button('仅保存').isDisabled());
  await button('恢复身份凭证文件').click();
  await rm(cert);
  await button('测试连接').click();
  await dialog().getByText(/所需的本机文件不可用/).first().waitFor();
  assert.ok(!(await dialog().innerText()).includes(basename(cert)));
  await writeFile(cert,'connector-file-fixture');
  await chooseCert(cert);
  await test();
  await save();
  console.log('PASS saved path hidden on restart, clear and restore, missing file diagnosed without its name, replacement');
  assert.deepEqual(errors,[]);
  console.log('PASS credential removal, second provider radio and multiline values, narrow dialog, no cross-provider settings');
  await install(inputForm.driver);
  await page.reload();
  await page.getByText('连接工作台',{exact:true}).waitFor();
  await verifyConnectionInput({page,profile,create,get,button,saved,save});
  assert.deepEqual(errors,[]);
} catch(error){
  if(page&&!page.isClosed()) console.log('Alerts',await page.getByRole('alert').allTextContents());
  throw error;
} finally {
  server.close();
  await desktop?.close();
  assert.equal(await realpath(dir),dir);
  assert.equal(dirname(dir),base);
  assert.ok(/^connbase-forms-[a-zA-Z0-9]+$/.test(basename(dir)));
  await rm(dir,{recursive:true,maxRetries:5,retryDelay:400});
}

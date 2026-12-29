// Test a packaged desktop or development build with an offline, disposable user profile.
import {strict as assert} from 'node:assert';
import {createRequire} from 'node:module';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {_electron} from 'playwright';
import offlineProfile from '../dist-fixtures/offline-profile.cjs';

const project=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const profile=await mkdtemp(join(tmpdir(),'cb-connection-draft-'));
const exe=process.env.CONNBASE_TEST_EXE;
const executablePath=exe?resolve(exe):createRequire(import.meta.url)('electron');
const env={...process.env};
for(const key of Object.keys(env)){
  if(/^(CONNBASE_|NEXUS_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL)/i.test(key))delete env[key];
}
const id='example.connection-draft';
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
        !options.detail.includes('example.connection-draft'))throw Error('Unexpected prompt');
      const response=globalThis.nextGrant??0;
      globalThis.nextGrant=0;
      return {response};
    };
  });
  await library();
  await desktop.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(1024,660));
}
const evidence=join(project,'release','qa','connection-draft');
const setPicker=file=>desktop.evaluate(({dialog},path)=>{
  dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]});
},file);
async function install(){
  await setPicker(join(project,'examples/sdk/connection-draft.cbp'));
  await button('导入本地插件').click();
  const preview=page.getByRole('dialog');
  await preview.getByText(id,{exact:true}).waitFor();
  const text=await preview.innerText();
  assert.ok(text.includes('connections:edit'));
  await preview.getByRole('checkbox').check();
  await button('确认安装',preview).click();
  await preview.waitFor({state:'hidden'});
  await card(id).waitFor();
}



const focus=()=>button('进入面板').click();
const child=host=>host.frameLocator('iframe');
const input=host=>child(host).locator('#choose');
async function open(){
  const [host]=await Promise.all([desktop.context().waitForEvent('page'),button('在工作台打开面板',card(id)).click()]);
  host.setDefaultTimeout(6000);
  host.on('console',msg=>{if(msg.type()==='error')console.error(msg.text().slice(0,240));});
  await focus();
  await child(host).locator('#choose:enabled').waitFor();
  return host;
}
async function permit(){
  await button('调用权限',card(id)).click();
  const perms=page.getByRole('dialog',{name:'调用权限'});
  await desktop.evaluate(()=>{globalThis.nextGrant=1;});
  await button('授权 预填连接编辑',perms).click();
  await button('撤销 预填连接编辑',perms).waitFor();
  await button('完成',perms).click();
}
const list=()=>page.evaluate(async()=>(await window.nexusApi.connections.list()).connections);
async function seed(){
  for(const type of ['sqlite','mysql']){
    await setPicker(join(project,'examples/optional/'+type+'.cbp'));
    await page.evaluate(async({type,path})=>{
      const {tools,connections}=window.nexusApi;
      const id='drivers.'+type;
      let installed=await tools.list();
      if(!installed.some(t=>t.id===id)){
        const pick=await tools.preview();
        installed=await tools.install(pick.token);
      }
      const driver=installed.find(t=>t.id===id);
      if(!driver?.enabled || !(await tools.verifyPackage(id,driver.version)).signed)throw Error('unsigned driver');
      const now=new Date().toISOString();
      await connections.save({id:crypto.randomUUID(),name:type==='sqlite'?'报表副本':'联调样例',
        type,env:'dev',connectorId:id,connectorSource:'local',
        host:'127.0.0.1',port:driver.connector.defaultPort,
        ...(type==='sqlite'?{filePath:path}:{username:'temporary',password:'only-for-disposable-profile',database:'reports'}),
        readOnly:false,ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
        ssl:{enabled:false,rejectUnauthorized:true},createdAt:now,updatedAt:now});
    },{type,path:join(profile,'temporary.sqlite')});
  }
  await desktop.close();
  await start();
  const rows=await list();
  assert.equal(rows.length,2);
  assert.deepEqual(rows.find(r=>r.type==='mysql').savedSecrets,['password']);
  return rows;
}
let host;
const dialog=()=>page.getByRole('dialog');
const choose=async(name)=>{
  await focus();
  await button('选择连接',child(host)).click();
  const box=page.getByRole('dialog',{name:'选择要编辑的连接'});
  const dropdown=box.getByRole('combobox');
  await dropdown.waitFor();
  const options=await dropdown.locator('option').allTextContents();
  const index=options.findIndex(option=>option.includes(name));
  assert.ok(index>0);
  await dropdown.selectOption({index});
  await button('提供字段说明',box).click();
  await box.waitFor({state:'hidden'});
  await child(host).getByText(/已取得字段说明/).waitFor();
};
const set=async(label,value)=>{
  const frame=child(host);
  await frame.getByRole('checkbox',{name:label,exact:true}).check();
  await frame.getByLabel(label+'建议值',{exact:true}).fill(value);
};
const review=async()=>{
  await focus();
  await button('在主窗口核对',child(host)).click();
  await dialog().getByText(/连接调整助手.*请求编辑/).waitFor();
  await child(host).getByText(/已打开编辑器/).waitFor();
};
const close=async()=>{
  await button('取消',dialog()).click();
  await dialog().waitFor({state:'hidden'});
};
const grant=async enabled=>{
  await page.evaluate(async({id,enabled})=>window.nexusApi.plugins.setAccess(id,'connections:edit',enabled),{id,enabled});
};
const saved=(type,rows)=>rows.find(r=>r.type===type);
try{
  offlineProfile.createOfflineProfile(profile);
  await mkdir(evidence,{recursive:true});
  await start();
  const originals=await seed();
  await install();
  host=await open();
  const frame=child(host);
  assert.equal(await frame.locator('#draft').isVisible(),false);
  await button('选择连接',frame).click();
  await frame.getByText(/请先在调用权限中授权预填连接编辑/).waitFor();
  assert.equal(await dialog().count(),0);
  await library();
  await permit();
  await button('在工作台打开面板',card(id)).click();
  await focus();
  await input(host).evaluate(()=>{
    window.replies=[];
    addEventListener('message',e=>{
      if(e.source===parent && e.data.type==='connbase.workspaceResult')window.replies.push(e.data);
    });
  });
  await button('选择连接',frame).click();
  await dialog().getByRole('combobox').waitFor();
  await close();
  await frame.getByText('已取消选择。',{exact:true}).waitFor();
  await choose('报表副本');
  assert.deepEqual(await frame.locator('#fields label').allTextContents().then(rows=>rows.map(s=>s.trim())),['连接名称','备注','标记颜色']);
  await set('连接名称','报表 · 只读核对');
  await set('备注','月度统计样例');
  await set('标记颜色','#0F8272');
  await host.screenshot({path:join(evidence,'draft.png'),scale:'css'});
  await review();
  assert.equal(await dialog().getByLabel('连接名称',{exact:true}).inputValue(),'报表 · 只读核对');
  assert.equal(await dialog().getByLabel('备注',{exact:true}).inputValue(),'月度统计样例');
  await page.screenshot({path:join(evidence,'review.png'),scale:'css',
    mask:[dialog().getByPlaceholder(/:memory:/)],maskColor:'#d7dce3'});
  await close();
  assert.deepEqual(await list(),originals);
  console.log('PASS signed SQLite and MySQL, no grant, picker cancellation, file fields, draft preview and discard');
  // Exercise the raw bridge as well as the template, with a synthetic user click and no saved values.
  const propose=async(fields,id)=>{
    await focus();
    await input(host).evaluate((_,{fields,id})=>{
      const ticket=window.replies.filter(r=>r.value?.ticket).at(-1).value.ticket;
      const b=document.createElement('button');
      b.id='probe';
      b.textContent='QA proposal';
      b.onclick=()=>{
        b.remove();
        parent.postMessage({type:'connbase.workspace',id,op:'openEdit',ticket,fields},'*');
      };
      document.body.prepend(b);
    },{fields,id});
    await frame.locator('#probe').click();
  };
  await choose('联调样例');
  await propose({password:'temporary-change'},'replacement');
  await dialog().getByText('替换密码',{exact:true}).first().waitFor();
  assert.equal((await dialog().innerText()).includes('temporary-change'),false);
  assert.equal(await dialog().locator('input[type="password"]').first().inputValue(),'temporary-change');
  await close();
  assert.deepEqual(await list(),originals);
  console.log('PASS password replacement stays masked and is discarded on cancel');
  await choose('联调样例');
  await set('主机地址','db.example.org');
  await set('端口','4406');
  await review();
  await dialog().getByText(/连接目标或认证设置已变更/).first().waitFor();
  assert.equal(await button('仅保存',dialog()).isDisabled(),true);
  assert.equal(await button('测试连接',dialog()).isDisabled(),true);
  assert.equal(await button('保存并连接',dialog()).isDisabled(),true);
  await button('清除受影响的凭据',dialog()).click();
  assert.equal(await button('仅保存',dialog()).isEnabled(),true);
  await close();
  assert.deepEqual(await list(),originals);
  await choose('联调样例');
  await set('连接名称','联调样例二');
  await review();
  await grant(false);
  await dialog().waitFor({state:'hidden'});
  await frame.getByText('预填连接编辑权限已撤销。',{exact:true}).waitFor();
  assert.deepEqual(await list(),originals);
  console.log('PASS changed endpoint blocks inherited secrets and revoking the grant withdraws an unsaved edit');
  await library();
  await permit();
  await button('在工作台打开面板',card(id)).click();
  await page.locator('button[title="切换深色主题"]').click();
  await choose('报表副本');
  await set('连接名称','报表 · 汇总');
  await set('备注','月度统计样例');
  await set('标记颜色','#0F8272');
  await review();
  await page.screenshot({path:join(evidence,'review-dark.png'),scale:'css',
    mask:[dialog().getByPlaceholder(/:memory:/)],maskColor:'#566072'});
  await dialog().getByLabel('连接名称',{exact:true}).fill('报表 · 人工核对');
  await button('测试连接',dialog()).click();
  await dialog().getByText(/测试通过|连接成功|测试成功/).first().waitFor();
  await button('仅保存',dialog()).click();
  await dialog().waitFor({state:'hidden'});
  const rows=await list();
  const sqlite=saved('sqlite',rows);
  assert.equal(sqlite.name,'报表 · 人工核对');
  assert.equal(sqlite.note,'月度统计样例');
  assert.equal(sqlite.color,'#0F8272');
  assert.equal(sqlite.filePath,saved('sqlite',originals).filePath);
  assert.equal(sqlite.id,saved('sqlite',originals).id);
  assert.deepEqual(saved('mysql',rows),saved('mysql',originals));
  const replies=await input(host).evaluate(()=>window.replies);
  assert.ok(replies.some(r=>r.value?.ticket && r.value?.fields.some(f=>f.key==='password')));
  for(const value of ['报表','联调','月度统计','127.0.0.1','temporary','reports','only-for-disposable-profile',...rows.map(r=>r.id)])
    assert.equal(JSON.stringify(replies).includes(value),false);
  assert.deepEqual(replies.at(-1).value,{opened:true});
  await desktop.close();
  await start();
  // The on-disk JSON omits absent optional fields. All actual stored values must survive.
  const persisted=JSON.parse(JSON.stringify(rows));
  assert.deepEqual(await list(),persisted);
  host=await open();
  assert.equal(await child(host).locator('#draft').isVisible(),false);
  await choose('报表 · 人工核对');
  await review();
  assert.equal(await dialog().getByLabel('连接名称',{exact:true}).inputValue(),'报表 · 人工核对');
  await close();
  console.log('PASS manual override, test real SQLite, save, restart, open unchanged and no leaked targets or save status');
  await choose('联调样例');
  await set('连接名称','不应覆盖');
  await set('主机地址','example.org:5432');
  await focus();
  await button('在主窗口核对',child(host)).click();
  await child(host).getByText(/请单独填写主机名/).waitFor();
  assert.equal(await dialog().count(),0);
  assert.deepEqual(await list(),persisted);
  await child(host).getByRole('checkbox',{name:'主机地址',exact:true}).uncheck();
  await host.waitForTimeout(400);
  await review();
  await page.evaluate(async record=>window.nexusApi.connections.save({...record,name:'主窗口的新版本'}),saved('mysql',rows));
  await button('仅保存',dialog()).click();
  await dialog().getByText(/连接、插件或授权已变化/).waitFor();
  assert.equal(saved('mysql',await list()).name,'主窗口的新版本');
  console.log('PASS invalid host rejected atomically and concurrent connection save wins');
  await page.evaluate(async id=>window.nexusApi.tools.setEnabled(id,false),id);
  await dialog().waitFor({state:'hidden'});
  assert.equal(saved('mysql',await list()).name,'主窗口的新版本');
  console.log('PASS disabling the source withdraws a visible draft and preserves the external edit');
}catch(error){
  if(host&&!host.isClosed())console.error('panel',await child(host).locator('body').innerText({timeout:800}).catch(()=>'unavailable'));
  if(page&&!page.isClosed())console.error('shell',(await page.locator('body').innerText()).slice(-350));
  throw error;
}finally{
  await desktop?.close();
  await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:400});
}

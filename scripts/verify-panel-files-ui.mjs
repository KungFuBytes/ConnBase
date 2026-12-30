// Test a packaged desktop or development build with an offline, disposable user profile.
import {strict as assert} from 'node:assert';
import {createRequire} from 'node:module';
import {mkdtemp,mkdir,rm,readFile,writeFile,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {_electron} from 'playwright';
import offlineProfile from '../dist-fixtures/offline-profile.cjs';

const project=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const profile=await mkdtemp(join(tmpdir(),'cb-panel-files-'));
const exe=process.env.CONNBASE_TEST_EXE;
const executablePath=exe?resolve(exe):createRequire(import.meta.url)('electron');
const env={...process.env};
for(const key of Object.keys(env)){
  if(/^(CONNBASE_|NEXUS_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL)/i.test(key))delete env[key];
}
const id='example.file-transfer';
let desktop,page;
const button=(name,root=page)=>root.getByRole('button',{name,exact:true});
const card=key=>page.locator('[data-plugin="'+key+'"]');
async function library(){
  await button('扩展中心').click();
  await page.getByRole('region',{name:'已安装插件',exact:true}).waitFor();
}
async function start(){
  desktop=await _electron.launch({executablePath,cwd:project,env,timeout:35000,
    args:['--user-data-dir='+profile,...(exe?[]:[project])]});
  assert.equal(resolve(await desktop.evaluate(({app})=>app.getPath('userData'))),resolve(profile));
  await desktop.evaluate(()=>{globalThis.fetch=async()=>{throw Error('offline');};});
  page=await desktop.firstWindow({timeout:20000});
  page.setDefaultTimeout(10000);
  await page.context().setOffline(true);
  await library();
}
const evidence=join(project,'release','qa','files');
const setPicker=file=>desktop.evaluate(({dialog},path)=>{
  dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]});
},file);
async function install(){
  await setPicker(join(project,'examples/sdk/files.cbp'));
  await button('导入本地插件').click();
  const preview=page.getByRole('dialog');
  await preview.getByText(id,{exact:true}).waitFor();
  const text=await preview.innerText();
  for(const key of ['read','write'])assert.ok(text.includes('files:'+key));
  await preview.getByRole('checkbox').check();
  await button('确认安装',preview).click();
  await preview.waitFor({state:'hidden'});
  await card(id).waitFor();
}


async function isolate(){
  await desktop.evaluate(({dialog,BrowserWindow})=>{
    const state=globalThis.fileFixture={allow:false,read:[],save:'',opens:0,saves:0,confirmations:0};
    BrowserWindow.getAllWindows()[0].setSize(1024,660);
    dialog.showMessageBox=async(_owner,options)=>{
      if(options.defaultId!==0 || options.cancelId!==0 || !options.detail.includes('example.file-transfer'))
        throw Error('unexpected prompt');
      if(options.title==='ConnBase · 文件访问')state.confirmations++;
      const allow=state.allow && ['ConnBase · 插件权限','ConnBase · 文件访问'].includes(options.title);
      state.allow=false;
      return {response:allow?1:0,checkboxChecked:false};
    };
    dialog.showOpenDialog=async(_owner,opts)=>{
      if(!opts.title.includes('example.file-transfer') || !opts.properties.includes('multiSelections'))throw Error('unexpected picker');
      state.opens++;
      const filePaths=state.read;
      state.read=[];
      return {canceled:!filePaths.length,filePaths};
    };
    dialog.showSaveDialog=async(_owner,opts)=>{
      if(!opts.title.includes('example.file-transfer') || !opts.properties.includes('showOverwriteConfirmation'))
        throw Error('unexpected save');
      state.saves++;
      const filePath=state.save;
      state.save='';
      return {canceled:!filePath,filePath};
    };
  });
}
const select=changes=>desktop.evaluate((_app,value)=>{Object.assign(globalThis.fileFixture,value);},changes);
const approval=allow=>select({allow});
const stats=()=>desktop.evaluate(()=>globalThis.fileFixture);
async function permit(channel,enabled,accept=true){
  const name=channel==='read'?'读取文件':'保存文件';
  await button('调用权限',card(id)).click();
  const perms=page.getByRole('dialog',{name:'调用权限'});
  await approval(enabled&&accept);
  await button((enabled?'授权':'撤销')+' '+name,perms).click();
  await button((enabled&&accept?'撤销':'授权')+' '+name,perms).waitFor();
  await button('完成',perms).click();
  const grants=await page.evaluate(key=>window.nexusApi.plugins.getAccess(key),id);
  assert.deepEqual([grants.ai,grants.cli,grants.mcp],[false,false,false]);
  assert.equal(grants['files:'+channel],enabled&&accept);
}
async function open(){
  await button('在工作台打开面板',card(id)).click();
  await page.locator('[data-panel-slot="'+id+'"]').waitFor();
  const end=Date.now()+7000;
  while(Date.now()<end){
    const ready=await desktop.evaluate(({BrowserWindow,WebContentsView})=>
      BrowserWindow.getAllWindows()[0].contentView.children.some(v=>v instanceof WebContentsView && v.getVisible()));
    if(ready){
      await button('进入面板').click();
      return;
    }
    await new Promise(resolve=>setTimeout(resolve,40));
  }
  throw Error('Expected visible files panel');
}

async function drop(child,files){
  const session=await desktop.context().newCDPSession(child);
  try{
    const data={items:[],files,dragOperationsMask:1};
    for(const type of ['dragEnter','dragOver','drop']){
      await session.send('Input.dispatchDragEvent',{type,x:78,y:108,data});
    }
  }finally{await session.detach();}
}
try{
  offlineProfile.createOfflineProfile(profile);
  await mkdir(evidence,{recursive:true});
  const folder=join(profile,'sources'),tree=join(folder,'工作记录');
  const segment='测试目录'+'很长的文件夹'.repeat(10);
  const nested=join(tree,segment),relative='工作记录/'+segment+'/清单.csv';
  const original=join(folder,'分块测试.bin'),empty=join(folder,'empty.csv'),large=join(folder,'long.bin');
  const out=join(folder,'output.bin');
  await mkdir(nested,{recursive:true});
  const source=Buffer.alloc(1024*1024+237);
  for(let i=0;i<source.length;i++)source[i]=(i*41+19)%251;
  await writeFile(original,source);
  await writeFile(empty,'');
  await writeFile(large,Buffer.alloc(40*1024*1024,107));
  await writeFile(join(nested,'清单.csv'),'a,b\n1,2\n');
  await writeFile(join(tree,'.private'),'hidden');
  await writeFile(out,'keep-this');
  await start();
  await install();
  await isolate();
  await permit('read',true,false);
  const opened=desktop.context().waitForEvent('page',{timeout:10000});
  await open();
  const child=await opened;
  child.setDefaultTimeout(8500);
  const frame=child.frameLocator('iframe');
  const status=frame.locator('#status');
  const wait=async text=>{
    try{await frame.getByText(text,{exact:true}).waitFor();}
    catch(error){console.log('Unexpected status:',await status.innerText());throw error;}
  };
  await frame.locator('body').evaluate(()=>{
    window.audit={types:[],metadata:[],lengths:[]};
    window.addEventListener('message',({source,data})=>{
      if(source!==parent || !data?.type?.startsWith('connbase.'))return;
      if(data.type==='connbase.drag' && !data.active)return;
      window.audit.types.push(data.type);
      if(data.value?.bytes){
        window.audit.lengths.push(data.value.bytes.byteLength);
        if(window.stopOnChunk){
          window.stopOnChunk=false;
          document.getElementById('stop').click();
        }
      }
      if(data.value?.files)window.audit.metadata.push(data.value.files);
    });
  });
  const audit=()=>frame.locator('body').evaluate(()=>window.audit);
  const temps=async()=> (await readdir(folder)).filter(f=>f.endsWith('.tmp'));
  await button('选择文件',frame).click();
  await wait('请在「调用权限」中授权读取文件');
  assert.equal((await stats()).opens,0);
  await library();
  await permit('read',true);
  await open();
  await button('选择文件',frame).click();
  await wait('已取消选择');
  await select({read:[original,empty,large]});
  await button('选择文件',frame).press('Enter');
  await wait('已选择 3 个文件');
  const copy=button('另存为 分块测试.bin',frame);
  await copy.click();
  await wait('请在「调用权限」中授权保存文件');
  assert.equal((await stats()).saves,0);
  assert.equal((await audit()).metadata[0].length,3);
  assert.ok(!JSON.stringify((await audit()).metadata).includes('sources'));
  console.log('PASS read denied, cancel pick, keyboard multi-select, basename metadata and separate save grant');
  await library();
  await permit('write',true);
  await open();
  await copy.click();
  await wait('已取消保存');
  await select({save:out});
  await frame.locator('body').evaluate(()=>{window.stopOnChunk=true;});
  await button('另存为 long.bin',frame).click();
  await wait('已取消复制，原文件未替换');
  await button('选择文件',frame).waitFor();
  await frame.locator('#pick:enabled').waitFor();
  assert.equal((await audit()).lengths[0],262144);
  assert.equal(await readFile(out,'utf8'),'keep-this');
  assert.deepEqual(await temps(),[]);
  await select({save:out});
  await copy.click();
  await wait('已保存 分块测试.bin · '+source.length.toLocaleString('zh-CN')+' 字节');
  assert.deepEqual(await readFile(out),source);
  assert.deepEqual((await audit()).lengths.slice(-5),[262144,262144,262144,262144,237]);
  assert.deepEqual(await temps(),[]);
  await child.screenshot({path:join(evidence,'files.png'),animations:'disabled'});
  await page.locator('button[title="切换深色主题"]').click();
  await frame.locator('html[data-cb-theme="dark"]').waitFor();
  await copy.waitFor();
  await child.screenshot({path:join(evidence,'files-dark.png'),animations:'disabled'});
  await select({save:out});
  await button('另存为 empty.csv',frame).click();
  await wait('已保存 empty.csv · 0 字节');
  assert.equal((await readFile(out)).length,0);
  console.log('PASS cancellation preserved original, five-chunk byte comparison, empty file, both themes and no temp files');
  await button('清空列表',frame).click();
  await wait('已清空列表，源文件未删除');
  await approval(false);
  await drop(child,[original]);
  await wait('已取消选择');
  await approval(true);
  await drop(child,[tree,original]);
  await wait('已选择 2 个文件');
  await frame.getByText(relative,{exact:true}).waitFor();
  const {metadata,types}=await audit();
  assert.equal((await stats()).confirmations,2);
  assert.ok(types.includes('connbase.drag'));
  assert.ok(types.includes('connbase.dropped'));
  assert.equal(metadata.at(-1).length,2);
  assert.ok(!JSON.stringify(metadata).includes('sources'));
  assert.equal(await frame.locator('body').evaluate(el=>el.scrollWidth<=innerWidth),true);
  await select({save:out});
  await button('另存为 '+relative,frame).click();
  await wait('已保存 清单.csv · 8 字节');
  assert.deepEqual(await readFile(out),Buffer.from('a,b\n1,2\n'));
  assert.deepEqual(await temps(),[]);
  console.log('PASS Chromium file drag, denied drop and confirmed folder, long relative path, hidden file skipped and nested file copy');
  await library();
  await permit('write',false);
  await open();
  await copy.click();
  await wait('请在「调用权限」中授权保存文件');
  await library();
  await permit('read',false);
  await open();
  await wait('读取文件权限已撤销');
  assert.equal(await frame.locator('tbody tr').count(),0);
  await button('关闭标签页 文件分块复制 · 面板').click();
  assert.deepEqual(await temps(),[]);
  console.log('PASS independent write and read revocation and panel cleanup');
}finally{
  await desktop?.close();
  await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:400});
}

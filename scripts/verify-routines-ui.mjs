// Run the two "签名包核对" tests in connectorPacks.test.ts with CONNBASE_TEST_ROUTINE_APP.
// Only the isolated fixture passes the transient login and drop callback. No production profile.
import assert from 'node:assert/strict';
import {mkdtemp,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {_electron} from 'playwright';

export async function verifyRoutineDesktop(exe,cbp,config,first,second,drop) {
  assert.equal(config.id,'isolated');
  assert.equal(config.host,'127.0.0.1');
  assert.equal(process.platform,'win32');
  const executablePath=await realpath(exe);
  assert.equal(basename(executablePath),'ConnBase.exe');
  assert.equal(basename(dirname(executablePath)),'win-unpacked');
  const project=resolve(dirname(fileURLToPath(import.meta.url)),'..');
  const env={...process.env};
  for(const key of Object.keys(env)){
    if(/^(CONNBASE_|NEXUS_|DEEPSEEK_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL|NODE_OPTIONS|NODE_PATH)/i.test(key))delete env[key];
  }
  const root=await realpath(tmpdir());
  const profile=await mkdtemp(join(root,'ConnBase-routine-ui-'));
  assert.equal(dirname(profile),root);
  assert.equal(await realpath(profile),profile);
  let app,page;
  const errors=[];
  try {
    const tool=join(profile,'routine-info.cbp');
    execFileSync(process.execPath,[join(project,'dist-sdk','cli.cjs'),'pack',join(project,'examples/sdk/routine-info'),tool],
      {cwd:profile,env,windowsHide:true,stdio:'pipe'});
    app=await _electron.launch({executablePath,cwd:profile,env,timeout:45000,
      args:['--user-data-dir='+profile,'--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
    page=await app.firstWindow({timeout:45000});
    const paths=await app.evaluate(({app})=>({packaged:app.isPackaged,profile:app.getPath('userData'),exe:app.getPath('exe')}));
    assert.equal(paths.packaged,true);
    assert.equal(await realpath(paths.profile),profile);
    assert.equal(await realpath(paths.exe),executablePath);
    await page.context().setOffline(true);
    page.on('pageerror',()=>errors.push('renderer'));
    await page.getByText('连接工作台',{exact:true}).waitFor();
    assert.equal(fileURLToPath(page.url()),join(dirname(executablePath),'resources','app.asar','dist','index.html'));
    assert.equal(await page.evaluate(async()=>(await window.nexusApi.connections.list()).connections.length),0);
    for(const [id,file] of [[config.connectorId,await realpath(cbp)],['example.routine-info',tool]]) {
      await app.evaluate(({dialog},file)=>{
        const original=dialog.showOpenDialog;
        dialog.showOpenDialog=async()=>{
          dialog.showOpenDialog=original;
          return {canceled:false,filePaths:[file]};
        };
      },file);
      await page.evaluate(async id=>{
        const {tools}=window.nexusApi;
        const preview=await tools.preview();
        if(preview.tool.id!==id)throw Error('Unexpected package');
        const found=(await tools.install(preview.token)).find(t=>t.id===id);
        if(!found?.enabled)throw Error('Missing package');
        if(found.connector && !(await tools.verifyPackage(id,found.version)).signed)throw Error('Unsigned connector');
      },id);
    }
    await page.evaluate(async({port,username,password,database,connectorId,type})=>{
      const now=new Date().toISOString();
      const id=crypto.randomUUID();
      const saved=await window.nexusApi.connections.save({id,name:'例程测试',type,env:'local',connectorId,connectorSource:'local',
        host:'127.0.0.1',port,username,password,database,deferCatalog:true,readOnly:true,createdAt:now,updatedAt:now,
        ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},ssl:{enabled:false,rejectUnauthorized:true}});
      if(saved.id!==id || saved.password)throw Error();
    },config).catch(()=>{throw Error('Could not save isolated profile');});
    await page.reload();
    page.setDefaultTimeout(15000);
    await app.evaluate(({dialog})=>{
      globalThis.reviews=[];
      dialog.showMessageBox=async(_owner,opts)=>{
        if(opts.title!=='ConnBase · 插件权限' || opts.message!=='允许工具使用这个连接？' || opts.defaultId!==0)
          throw Error('Unexpected prompt');
        globalThis.reviews.push(opts.detail);
        return {response:1};
      };
    });
    const button=(name,ctx=page)=>ctx.getByRole('button',{name,exact:true});
    await page.getByRole('complementary').getByTitle(/^例程测试 · /).click();
    await button('函数和存储过程').click();
    const pg=config.type==='postgresql';
    const panel=page.locator('.qs-panel:visible');
    const picker=page.getByLabel('例程所在库',{exact:true});
    if(!pg)await picker.selectOption('shop');
    await page.getByLabel('筛选例程名',{exact:true}).fill('cb_calc');
    await button('查找例程').click();
    async function open(item,keyboard=false) {
      const kind=item.type==='function'?'函数':'存储过程';
      const label=[item.database,item.schema,kind,item.name+(item.signature??'')].filter(Boolean).join(' / ');
      const row=button(label);
      if(keyboard)await row.press('Shift+F10');
      else await row.click({button:'right'});
      const menu=page.getByRole('menu',{name:'对象操作'});
      await menu.getByRole('menuitem',{name:'例程核对 · 例程',exact:true}).click();
      await panel.getByText(label,{exact:true}).or(panel.getByRole('alert')).first().waitFor();
    }
    async function authorize(item) {
      await button('授权例程',panel).click();
      await button('撤销例程授权',panel).waitFor();
      await button('运行',panel).click();
      const output=panel.getByRole('table',{name:'插件输出'});
      await output.waitFor();
      assert.deepEqual(await output.getByRole('cell').allTextContents(),[item.database,item.schema??'—','—',
        item.type==='function'?'函数':'存储过程',item.name,item.signature??'—']);
    }
    await open(first);
    await authorize(first);
    await open(second,true);
    await panel.getByText(/当前入口与已授权连接或例程不同/).waitFor();
    assert.equal(await button('运行',panel).isDisabled(),true);
    await button('撤销例程授权',panel).click();
    await authorize(second);
    await button('撤销例程授权',panel).click();
    await open(first,true);
    await authorize(first);
    await drop();
    await button('运行',panel).click();
    await panel.getByRole('alert').waitFor();
    assert.equal(await panel.getByRole('table',{name:'插件输出'}).count(),0);
    await button('撤销例程授权',panel).click();
    const alternate=pg?{database:'postgres',schema:'audit',name:'cb_calc_proc',type:'procedure',signature:'()'}:
      {...second,database:'shopmirror'};
    if(!pg)await picker.selectOption('shopmirror');
    await open(alternate);
    await authorize(alternate);
    const prompts=await app.evaluate(()=>globalThis.reviews);
    assert.equal(prompts.length,4);
    assert.doesNotMatch(JSON.stringify(prompts),/PRIVATE_DEFAULT|127\.0\.0\.1|password/i);
    assert.deepEqual(errors,[]);
    console.log('PASS routine UI',config.type,'mouse, keyboard, conflict, revoke, dropped target and procedure');
  }catch(error){
    if(page && !page.isClosed())console.log('UI state',await page.evaluate(()=>({
      alerts:document.querySelectorAll('[role=alert]').length,tools:document.querySelectorAll('.qs-panel').length,
      menu:document.querySelectorAll('[role=menuitem]').length,folder:document.body.innerText.includes('函数和存储过程'),
      input:document.body.innerText.includes('例程所在库'),routines:document.body.innerText.includes('cb_calc'),
    })).catch(()=>null));
    throw error;
  }finally{
    await app?.close();
    await rm(profile,{recursive:true,force:true,maxRetries:12,retryDelay:220});
  }
}

import { _electron } from 'playwright';
import assert from 'node:assert/strict';
import {realpath} from 'node:fs/promises';
import {resolve} from 'node:path';

export async function withDesktop(profile,check,ca){
  const executablePath=resolve(process.env.CONNBASE_TEST_EXE);
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>
    !/^(CONNBASE_|NEXUS_|ELECTRON_RUN_AS_NODE|NODE_|VITE_|DEEPSEEK_|OPENAI_|AWS_|GITHUB_|GITEE_)/i.test(key)));
  if(ca)env.NODE_EXTRA_CA_CERTS=ca;
  const app=await _electron.launch({executablePath,env,cwd:profile,args:['--user-data-dir='+profile],
    chromiumSandbox:true,timeout:35000});
  try{
    const page=await app.firstWindow({timeout:30000});
    const status=await app.evaluate(({app,safeStorage,BrowserWindow})=>({
      packaged:app.isPackaged,version:app.getVersion(),profile:app.getPath('userData'),uid:process.getuid?.(),
      sandbox:!app.commandLine.hasSwitch('no-sandbox')&&
        BrowserWindow.getAllWindows().every(w=>w.webContents.getLastWebPreferences().sandbox===true),
      secure:safeStorage.isEncryptionAvailable(),
      backend:process.platform==='linux'?safeStorage.getSelectedStorageBackend():process.platform
    }));
    assert.equal(await realpath(status.profile),await realpath(profile));
    assert.ok(status.packaged&&status.sandbox&&status.secure,'Expected a packaged app with sandbox and system keyring');
    if(process.platform==='linux'){
      assert.ok(status.uid>0);
      assert.match(status.backend,/^(gnome_libsecret|kwallet(?:5|6)?)$/);
    }
    console.log('\nCHECK desktop',status.version,status.backend,'sandbox enabled');
    const errors=[];
    page.on('pageerror',e=>errors.push(e.name));
    page.setDefaultTimeout(12000);
    await page.context().setOffline(true);
    await page.getByText('连接工作台',{exact:true}).waitFor();
    await check({page,app,version:status.version});
    assert.deepEqual(errors,[]);
  }finally{await app.close();}
}

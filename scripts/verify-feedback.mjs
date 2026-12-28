// Isolated local-only feedback check. No external submissions or real clipboard writes.
import offlineProfile from '../dist-fixtures/offline-profile.cjs';
import { _electron } from 'playwright';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import assert from 'node:assert/strict';

const { createOfflineProfile } = offlineProfile;
const profile=await mkdtemp(join(tmpdir(),'cb-feedback-'));
const packaged=process.env.CONNBASE_TEST_EXE;
const env={...process.env};
for(const key of Object.keys(env))if(/^(CONNBASE_|VITE_DEV_SERVER_URL|ELECTRON_RUN_AS_NODE)/i.test(key))delete env[key];
let app;
try {
  await mkdir('release/qa',{recursive:true});
  createOfflineProfile(profile);
  app=await _electron.launch({env,executablePath:packaged?resolve(packaged):createRequire(import.meta.url)('electron'),
    args:['--user-data-dir='+profile,...(packaged?[]:[process.cwd()])]});
  assert.equal(await app.evaluate(({app})=>app.getPath('userData')),profile);
  const file=join(profile,'feedback.txt');
  await app.evaluate(({dialog},path)=>{
    let calls=0;
    dialog.showSaveDialog=async()=>++calls===1?{canceled:true}:{canceled:false,filePath:path};
    globalThis.feedbackNetworkCalls=0;
    globalThis.fetch=async()=>{globalThis.feedbackNetworkCalls++;throw Error('Offline');};
  },file);
  const page=await app.firstWindow();
  page.setDefaultTimeout(6500);
  const button=name=>page.getByRole('button',{name,exact:true});
  await button('内测反馈').click();
  const dialog=page.getByRole('dialog');
  await button('预览反馈').click();
  await dialog.getByLabel(/任务结果/).selectOption({label:'获得帮助后完成'});
  await dialog.getByLabel(/首次遇到困难/).selectOption({label:'测试连接'});
  await dialog.getByLabel(/补充说明/).fill('第一次使用时希望能更快找到 SSH 设置。');
  await dialog.screenshot({path:'release/qa/feedback.png',animations:'disabled',scale:'css'});
  await button('预览反馈').click();
  await button('返回修改').click();
  assert.equal(await dialog.getByLabel(/补充说明/).inputValue(),'第一次使用时希望能更快找到 SSH 设置。');
  await button('预览反馈').click();
  const expected=await dialog.locator('pre').innerText();
  assert.ok(expected.includes('获得帮助后完成')&&expected.includes('测试连接'));
  await button('保存为文本').click();
  await button('保存为文本').click();
  await dialog.getByText(/已保存到本机/).waitFor();
  assert.equal(await readFile(file,'utf8'),expected);
  await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async(text)=>window.feedbackCopy=text}}));
  await button('复制反馈').click();
  await dialog.getByText(/已复制/).waitFor();
  assert.equal(await page.evaluate(()=>window.feedbackCopy),expected);
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
  assert.equal(await app.evaluate(()=>globalThis.feedbackNetworkCalls),0);
  console.log('PASS feedback, validation, edit, cancel, local save and clipboard equal preview, zero network');
}finally{
  await app?.close();
  await rm(profile,{recursive:true,force:true,maxRetries:8,retryDelay:300});
}

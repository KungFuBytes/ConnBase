// The public desktop uses verified release CBPs from its cache, with no account or HTTP traffic.
import {strict as assert} from 'node:assert';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {_electron} from 'playwright';
import fixture from '../dist-fixtures/offline-profile.cjs';
import {readPluginLock} from './fetch-plugins.mjs';

const releases=readPluginLock();
const profile=await mkdtemp(join(tmpdir(),'cb-directory-'));
const root=resolve(fileURLToPath(new URL('../',import.meta.url)));
const env={...process.env};
for(const k of Object.keys(env)) if(/^(CONNBASE_|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL)/i.test(k)) delete env[k];
let desktop;
try {
  fixture.createOfflineProfile(profile);
  desktop=await _electron.launch({cwd:root,env,executablePath:createRequire(import.meta.url)('electron'),
    args:['--user-data-dir='+profile,root]});
  assert.equal(resolve(await desktop.evaluate(({app})=>app.getPath('userData'))),resolve(profile));
  const page=await desktop.firstWindow();
  page.setDefaultTimeout(10000);
  await page.context().setOffline(true);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  const click=(name,context=page)=>context.getByRole('button',{name,exact:true}).click();
  await click('扩展中心');
  await click('官方目录');
  const directory=page.getByRole('region',{name:'官方插件目录'});
  const search=directory.getByRole('searchbox');
  await search.waitFor();
  assert.equal(await directory.locator('[data-release]').count(),releases.length);
  await page.keyboard.press('Control+f');
  assert.ok(await search.evaluate(el=>document.activeElement===el));
  await search.fill('mysql.binlog.read');
  const row=directory.locator('[data-release="drivers.mysql"]');
  await row.locator('summary').click();
  const sha=releases.find(p=>p.id==='drivers.mysql').sha256;
  assert.ok((await row.innerText()).includes(sha));
  await page.locator('button[title="切换深色主题"]').click();
  await page.setViewportSize({width:650,height:650});
  assert.ok(await directory.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await click('预览安装',row);
  const review=page.getByRole('dialog');
  await review.getByText('官方目录 · 离线包',{exact:true}).waitFor();
  assert.ok((await review.innerText()).includes(sha));
  assert.equal(await page.evaluate(async()=> (await window.nexusApi.tools.list()).length),0);
  await click('取消',review);
  await click('预览安装',row);
  await review.getByRole('checkbox').check();
  await click('确认安装',review);
  const installed=page.locator('[data-plugin="drivers.mysql"]');
  await installed.waitFor();
  await click('核验来源与权限',installed);
  await installed.getByText(/与官方发行目录完全一致/).waitFor();
  assert.ok((await installed.innerText()).includes(sha));
  await click('官方目录');
  await row.waitFor();
  assert.equal(await row.getByRole('button',{name:'预览安装'}).count(),0);
  await search.fill('json');
  await directory.getByLabel('获取方式',{exact:true}).selectOption('gitee');
  await directory.getByLabel('获取方式',{exact:true}).selectOption('offline');
  await click('预览安装',directory.locator('[data-release="tools.json"]'));
  assert.match(await review.innerText(),/已核对官方发行包摘要/);
  await click('取消',review);
  if(process.argv.includes('--online')) {
    const release=releases.find(p=>p.id==='tools.json');
    for(const source of ['github','gitee']) {
      const result=await page.evaluate(async source=>{
        const tools=window.nexusApi.tools;
        try {
          const preview=await tools.previewOfficial('tools.json',source);
          return {id:preview.tool.id,version:preview.tool.version,hash:preview.packageHash};
        } catch(error) {
          return {failure:String(error).replace(/https?:\S+/g,'[url]').slice(0,160)};
        } finally {await tools.cancelPreview();}
      },source);
      if(result.failure) {
        console.error('FAIL',source,result.failure);
        process.exitCode=1;
      } else {
        assert.deepEqual(result,{id:release.id,version:release.version,hash:release.sha256});
        console.log('PASS',source,release.id,release.version,'live download and digest, preview discarded');
      }
    }
    assert.deepEqual(await page.evaluate(async()=> (await window.nexusApi.tools.list()).map(item=>item.id)),['drivers.mysql']);
  }
  assert.deepEqual(errors,[]);
  console.log('PASS — offline releases, capability search, narrow dark view, digest, cancellation, reviewed install, channel choice.');
} finally {
  await desktop?.close();
  await rm(profile,{recursive:true,force:true,maxRetries:8,retryDelay:150});
}

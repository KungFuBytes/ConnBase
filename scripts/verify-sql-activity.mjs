// Real SQL tab and dialog, with an in-memory IPC fixture. Signed servers run in Vitest.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { build as buildStyles } from 'vite';

const fixture = await build({
  stdin:{loader:'tsx',resolveDir:process.cwd(),contents:`
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { SqlQueryTab } from './src/renderer/components/workbench/SqlQueryTab';
    import { useAppStore } from './src/renderer/store/useAppStore';
    const database='sample';
    const dbType=location.pathname.slice(1);
    const tab={id:'tab',kind:'sql-query',dbType,connectionId:'c',database,initialSql:"SELECT 'do-not-send'"};
    useAppStore.setState({
      connections:[{id:'c',name:'临时连接'.repeat(20),env:'prod',type:dbType}],
      sqlTrees:{c:{databases:[{name:database,tables:[]}]}},
      tabs:[tab],activeTabId:tab.id,selectedConnectionId:'c',
    });
    window.requests=[];
    const row=(session,seconds,state,operation='')=>({session,seconds,state,operation});
    const sample=rows=>({sampledAt:Date.now(),truncated:false,rows});
    window.nexusApi={sql:{
      onSlowLogProgress:fn=>{window.progress=fn;return ()=>{window.progress=null;};},
      slowLog:async req=>{
        window.logRequest=req;
        window.progress({requestId:req.requestId,read:1048576,size:2097152});
        if (window.logPending) return new Promise(resolve=>{window.finishLog=resolve;});
        return {format:req.format,count:3,size:1048576,lines:50,ignoredLines:2,totalMs:100,
          issues:{metrics:1},examples:[{line:13,issue:'metrics'}],groups:[
            {operation:'SELECT',pattern:'SELECT … FROM … WHERE … = ?',fingerprint:'abc123',totalMs:80,maxMs:80,count:1,
              firstLine:44,slowestLine:44,examined:10000,sent:5,lockMs:3},
            {operation:'UPDATE',pattern:'UPDATE … SET … = ?',fingerprint:'def456',totalMs:20,maxMs:15,count:2,
              firstLine:15,slowestLine:32,examined:5,sent:0,lockMs:0},
          ]};
      },
      executionOptions:async()=>({cancel:true,manual:true}),
      cancelQuery:async id=>{window.cancelled=id;},
      activity:async req=>{
        window.requests.push(req);
        if (window.mode==='pending') return new Promise(()=>{});
        if (window.mode==='offline') throw Error('连接已更换');
        const restricted=window.mode==='restricted';
        return {
          engine:dbType,database,
          queries:{...sample([row(11,23,'执行中','UPDATE'),row(8,1,'执行中','SELECT')]),truncated:true},
          transactions:sample([row(41,75,'事务内空闲'),row(11,23,'等待锁')]),
          locks:restricted ? {...sample([]),error:'请核对锁等待权限'} : sample([{...row(11,19,'事务 ID 锁'),blocker:41}]),
        };
      },
    }};
    createRoot(document.querySelector('#root')).render(<SqlQueryTab tab={tab}/>);
  `},bundle:true,write:false,loader:{'.css':'empty'},define:{'process.env.NODE_ENV':'"production"'},
});
const style=await buildStyles({logLevel:'error',build:{write:false,rollupOptions:{input:'src/renderer/index.css'}}});
const css=style.output.find(f=>f.fileName.endsWith('.css')).source+'\n'+await readFile('src/renderer/design-system/react.css','utf8');
const browser = await chromium.launch();
try {
  const errors=[];
  for (const engine of ['mysql','postgresql','sqlite']) {
    const page=await browser.newPage({viewport:engine==='mysql'?{width:960,height:680}:{width:480,height:400}});
    page.setDefaultTimeout(5000);
    page.on('pageerror',error=>errors.push(error.message));
    await page.route('http://localhost/**',route=>route.fulfill({contentType:'text/html',
      body:'<!doctype html><html><body><div id="root" style="height:100vh"></div></body></html>'}));
    await page.goto('http://localhost/'+engine);
    await page.addStyleTag({content:css});
    await page.addScriptTag({content:fixture.outputFiles[0].text});
    const button=name=>page.getByRole('button',{name,exact:true});
    await button('运行').waitFor();
    if (engine==='sqlite') {
      assert.equal(await button('会话诊断').count(),0);
      await page.close();
      continue;
    }
    const dialog=page.getByRole('dialog',{name:'会话诊断'});
    await button('会话诊断').click();
    await page.getByRole('table',{name:'锁等待'}).waitFor();
    assert.equal(await button('关闭诊断').evaluate(el=>el===document.activeElement),true);
    assert.deepEqual(await page.evaluate(()=>window.requests.map(v=>Object.keys(v).sort())),[['connectionId','database','requestId']]);
    assert.deepEqual(await page.evaluate(()=>window.requests.map(v=>[v.connectionId,v.database])),[['c','sample']]);
    assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth));
    await page.evaluate(()=>document.documentElement.dataset.cbTheme='dark');
    await button('历史慢日志').click();
    const history=page.getByRole('dialog',{name:'历史慢日志',exact:true});
    await button('选择慢日志文件').click();
    await history.getByRole('table',{name:'慢日志指纹'}).waitFor();
    assert.deepEqual(await page.evaluate(()=>Object.keys(window.logRequest).sort()),['format','requestId']);
    assert.equal(await page.evaluate(()=>window.logRequest.format),engine);
    assert.ok(await history.evaluate(el=>el.scrollWidth<=el.clientWidth));
    assert.equal(await history.getByText('锁耗时 ms',{exact:true}).count(),engine==='mysql'?1:0);
    await history.getByLabel('降序排列').selectOption('count');
    assert.match(await history.locator('tbody tr').first().innerText(),/def456/);
    await history.getByLabel('语句类型').selectOption('SELECT');
    assert.equal(await history.locator('tbody tr').count(),1);
    await history.getByText('查看前 20 个问题位置').click();
    await history.getByText(/第 13 行/).waitFor();
    await page.evaluate(()=>window.logPending=true);
    await button('另选慢日志').click();
    await history.getByText(/已读取 1 MiB/).waitFor();
    await button('取消读取').click();
    assert.equal(await page.evaluate(()=>window.cancelled===window.logRequest.requestId),true);
    await page.evaluate(()=>window.finishLog(null));
    await history.getByText(/本次分析已取消/).waitFor();
    assert.equal(await history.locator('tbody tr').count(),1);
    await page.keyboard.press('Escape');
    await history.waitFor({state:'detached'});
    assert.ok(await dialog.isVisible());
    await button('41').click();
    await page.getByText('事务内空闲',{exact:true}).waitFor();
    assert.equal(await page.getByLabel('筛选会话编号').inputValue(),'41');
    assert.equal(await page.getByLabel('持续时间').inputValue(),'0');
    await page.getByText('阻塞 1 个会话',{exact:true}).waitFor();
    await page.getByLabel('筛选会话编号').clear();
    await button('慢查询 1').click();
    await page.getByText(/前 100 条/).waitFor();
    await page.getByLabel('持续时间').selectOption('1');
    await button('慢查询 2').waitFor();
    await page.getByLabel('持续时间').selectOption('60');
    await page.getByText(/当前可见范围内没有匹配记录/).waitFor();
    assert.equal(await page.evaluate(()=>window.requests.length),1);
    await page.evaluate(()=>window.mode='restricted');
    await button('刷新诊断').click();
    await button('锁等待 不可用').click();
    await dialog.getByText('请核对锁等待权限').waitFor();
    assert.equal(await dialog.locator('table').count(),0);
    await page.evaluate(()=>window.mode='offline');
    await button('刷新诊断').click();
    await page.getByText('连接已更换').waitFor();
    await page.evaluate(()=>window.mode='pending');
    await button('刷新诊断').click();
    await page.getByText(/正在读取当前库/).waitFor();
    assert.ok(await button('刷新诊断').isDisabled());
    await page.keyboard.press('Escape');
    await dialog.waitFor({state:'detached'});
    await page.waitForFunction(()=>window.cancelled===window.requests.at(-1).requestId);
    assert.ok(await button('会话诊断').evaluate(el=>el===document.activeElement));
    assert.equal(await page.evaluate(()=>new Set(window.requests.map(v=>v.requestId)).size),4);
    await page.close();
  }
  assert.deepEqual(errors,[]);
  console.log('SQL 会话诊断通过。覆盖双主题、窄屏、锁双方定位、筛选、失败重试、焦点和关闭取消。');
} finally {
  await browser.close();
}

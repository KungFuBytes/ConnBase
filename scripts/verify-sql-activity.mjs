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
    const connectedAt='2026-12-29T01:00:00.000Z';
    useAppStore.setState({
      page:'workbench',statuses:{c:{connectionId:'c',status:'connected',connectedAt}},
      connections:[{id:'c',name:'临时连接'.repeat(20),env:'prod',type:dbType}],
      sqlTrees:{c:{databases:[{name:database,tables:[]},{name:'other',tables:[]}]}},
      tabs:[tab],activeTabId:tab.id,selectedConnectionId:'c',
    });
    window.setStatus=status=>useAppStore.setState({statuses:{c:{connectionId:'c',status,connectedAt:'2026-12-29T02:00:00.000Z'}}});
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
        const offset=100*window.requests.length;
        window.requests.push({...req});
        if (window.mode==='pending') await new Promise(resolve=>{window.finishActivity=resolve;});
        if (window.mode==='offline') throw Error('连接已更换');
        const restricted=window.mode==='restricted';
        return {
          engine:dbType,database:req.database,sessionToken:'a'.repeat(64),
          queries:{...sample([row(offset+11,23,'执行中','UPDATE'),row(offset+8,1,'执行中','SELECT')]),truncated:true},
          transactions:sample([row(offset+41,75,'事务内空闲'),row(offset+11,23,'等待锁')]),
          locks:restricted ? {...sample([]),error:'请核对锁等待权限'} : sample([{...row(offset+11,19,'事务 ID 锁'),blocker:offset+41}]),
        };
      },
    }};
    createRoot(document.querySelector('#root')).render(<SqlQueryTab tab={tab}/>);
  `},bundle:true,write:false,loader:{'.css':'empty'},define:{'process.env.NODE_ENV':'"production"'},
});
const style=await buildStyles({logLevel:'error',build:{write:false,rollupOptions:{input:'src/renderer/index.css'}}});
const css=style.output.find(f=>f.fileName.endsWith('.css')).source+'\n'+await readFile('src/renderer/design-system/react.css','utf8');
const browser = await chromium.launch();
const errors=[];
async function openPage(engine,timed=false) {
  const page=await browser.newPage({viewport:engine==='mysql'?{width:960,height:680}:{width:480,height:400}});
  page.setDefaultTimeout(5000);
  page.on('pageerror',error=>errors.push(error.message));
  await page.route('http://localhost/**',route=>route.fulfill({contentType:'text/html',
    body:'<!doctype html><html><body><div id="root" style="height:100vh"></div></body></html>'}));
  await page.goto('http://localhost/'+engine);
  if (timed) {
    await page.clock.install({time:new Date('2026-12-29T01:00:00Z')});
    await page.clock.pauseAt(new Date('2026-12-29T01:01:00Z'));
  }
  await page.addStyleTag({content:css});
  await page.addScriptTag({content:fixture.outputFiles[0].text});
  const button=name=>page.getByRole('button',{name,exact:true});
  const dialog=page.getByRole('dialog',{name:'会话诊断'});
  await button('运行').waitFor();
  if (engine!=='sqlite') {
    await button('会话诊断').click();
    await dialog.getByRole('table',{name:'锁等待'}).waitFor();
  }
  return {page,button,dialog};
}

async function verifyRequests(page,count) {
  const requests=await page.evaluate(()=>window.requests);
  assert.equal(requests.length,count);
  assert.equal(new Set(requests.map(v=>v.requestId)).size,count);
  for (const [i,request] of requests.entries()) {
    assert.deepEqual(Object.keys(request).sort(),['connectionId','database','requestId','sessionToken']);
    assert.equal(request.connectionId,'c');
    assert.equal(request.database,'sample');
    assert.ok(request.requestId);
    assert.equal(request.sessionToken,i===0?null:'a'.repeat(64));
  }
  assert.ok(!await page.locator('body').evaluate(el=>el.innerHTML.includes('a'.repeat(64))));
}

// Let React commit the new snapshot and arm its next timeout without advancing
// the test clock. MessageChannel is independent of the page's mocked timers.
async function settle(page) {
  await page.evaluate(async()=>{
    for (let i=0;i<2;i++) await new Promise(resolve=>{
      const {port1,port2}=new MessageChannel();
      port1.onmessage=()=>{port1.close();port2.close();resolve();};
      port2.postMessage(null);
    });
  });
}

async function advance(page,ms,expected) {
  await settle(page);
  await page.clock.fastForward(ms);
  await settle(page);
  assert.equal(await page.evaluate(()=>window.requests.length),expected);
}

async function verifySampling(engine) {
  const {page,button,dialog}=await openPage(engine,true);
  const interval=dialog.getByLabel('采样间隔');
  assert.equal(await interval.inputValue(),'10');
  assert.deepEqual(await interval.locator('option').evaluateAll(all=>all.map(o=>o.value)),['10','30','60']);
  await advance(page,60000,1);
  await page.evaluate(()=>window.mode='pending');
  await button('开始连续采样').click();
  await button('暂停采样').waitFor();
  await advance(page,9999,1);
  await advance(page,1,2);
  // The second round lasts much longer than a period. Do not overlap it
  // or try to catch up immediately when its response arrives.
  await advance(page,45000,2);
  await page.evaluate(()=>{window.mode='restricted';window.finishActivity();});
  await button('锁等待 不可用').waitFor();
  await page.evaluate(()=>window.mode='normal');
  await advance(page,9999,2);
  await advance(page,1,3);
  await button('241').waitFor();
  await button('采样记录 3').click();
  const history=dialog.getByRole('table',{name:'采样记录'});
  const rows=history.locator('tbody tr');
  await history.waitFor();
  assert.equal(await rows.count(),3);
  assert.deepEqual(await history.getByRole('columnheader').allTextContents(),
    ['采样时间','活动语句','未结束事务','锁等待','最长等待（秒）']);
  const metrics=i=>rows.nth(i).locator('td').evaluateAll(cells=>cells.slice(1).map(c=>c.textContent.trim()));
  const name=dialog.locator('strong span[title="sample"]');
  assert.ok(await name.evaluate(el=>el.scrollWidth<=el.clientWidth && el.getBoundingClientRect().right<=el.closest('dialog').getBoundingClientRect().right));
  assert.deepEqual(await metrics(0),['2+','2','1','19']);
  assert.deepEqual((await metrics(1)).slice(0,3),['2+','2','不可用']);
  assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth));
  await verifyRequests(page,3);
  await rows.nth(1).getByRole('button').click();
  await button('开始连续采样').waitFor();
  await button('锁等待 不可用').click();
  await dialog.getByText('请核对锁等待权限').waitFor();
  await button('慢查询 1').click();
  const queries=dialog.getByRole('table',{name:'慢查询'});
  await queries.getByText('111',{exact:true}).waitFor();
  await advance(page,60000,3);
  await button('返回最新').click();
  await queries.getByText('211',{exact:true}).waitFor();
  await interval.selectOption('30');
  await page.evaluate(()=>window.mode='offline');
  await button('开始连续采样').click();
  await advance(page,29999,3);
  await advance(page,1,4);
  await dialog.getByText(/连接已更换/).waitFor();
  await button('开始连续采样').waitFor();
  await queries.getByText('211',{exact:true}).waitFor();
  await button('采样记录 3').waitFor();
  await advance(page,90000,4);
  await verifyRequests(page,4);
  await page.close();
}

async function verifyRetention() {
  const {page,button,dialog}=await openPage('mysql',true);
  await button('开始连续采样').click();
  for (let i=2;i<=121;i++) await advance(page,10000,i);
  await button('暂停采样').click();
  await advance(page,30000,121);
  await button('采样记录 120').click();
  const rows=dialog.getByRole('table',{name:'采样记录'}).locator('tbody tr');
  assert.equal(await rows.count(),120);
  await button('12041').waitFor();
  // The first sample was evicted. The oldest retained one is round two.
  await rows.last().getByRole('button').click();
  await button('141').waitFor();
  await button('返回最新').click();
  await button('12041').waitFor();
  await verifyRequests(page,121);
  await page.close();
}

async function verifyVisibility() {
  const {page,button,dialog}=await openPage('postgresql',true);
  const visibility=hidden=>page.evaluate(hidden=>{
    Object.defineProperties(document,{
      hidden:{value:hidden,configurable:true},
      visibilityState:{value:hidden?'hidden':'visible',configurable:true},
    });
    document.dispatchEvent(new Event('visibilitychange'));
  },hidden);
  await dialog.getByLabel('采样间隔').selectOption('60');
  await button('开始连续采样').click();
  await advance(page,59999,1);
  await advance(page,1,2);
  await button('141').waitFor();
  await visibility(true);
  await button('开始连续采样').waitFor();
  await advance(page,120000,2);
  await visibility(false);
  await advance(page,120000,2);
  await verifyRequests(page,2);
  await page.close();
}

async function verifyCancel(action) {
  const {page,button,dialog}=await openPage('mysql',true);
  await page.evaluate(()=>window.mode='pending');
  await button('开始连续采样').click();
  await advance(page,10000,2);
  if (action==='close') await button('关闭诊断').click();
  if (action==='disconnect') await page.evaluate(()=>window.setStatus('disconnected'));
  if (action==='switch') {
    // The modal makes the background inert. Exercise the real tab's change handler.
    await page.locator('select[aria-label="当前数据库"]').evaluate(select=>{
      select.value='other';
      select.dispatchEvent(new Event('change',{bubbles:true}));
    });
  }
  await dialog.waitFor({state:'detached'});
  await page.waitForFunction(()=>window.cancelled===window.requests.at(-1).requestId);
  await advance(page,30000,2);
  await verifyRequests(page,2);
  if (action==='disconnect') await page.evaluate(()=>window.setStatus('connected'));
  await page.evaluate(()=>window.mode='normal');
  await button('会话诊断').click();
  await button('241').waitFor();
  assert.deepEqual(await page.evaluate(()=>window.requests.slice(2).map(v=>[v.database,v.sessionToken])),
    [[action==='switch'?'other':'sample',null]]);
  // Old IPC may complete despite cancellation. It must not re-enter the new dialog.
  await page.evaluate(()=>window.finishActivity());
  await advance(page,60000,3);
  await button('采样记录 1').waitFor();
  await button('241').waitFor();
  assert.equal(await button('141').count(),0);
  await page.close();
}

try {
  for (const engine of ['mysql','postgresql','sqlite']) {
    const {page,button,dialog}=await openPage(engine);
    if (engine==='sqlite') {
      assert.equal(await button('会话诊断').count(),0);
      await page.close();
      continue;
    }
    assert.equal(await button('关闭诊断').evaluate(el=>el===document.activeElement),true);
    await verifyRequests(page,1);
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
    await verifyRequests(page,4);
    await page.close();
  }
  for (const engine of ['mysql','postgresql']) await verifySampling(engine);
  await verifyRetention();
  await verifyVisibility();
  for (const action of ['close','switch','disconnect']) await verifyCancel(action);
  assert.deepEqual(errors,[]);
  console.log('SQL 会话诊断通过。覆盖双主题、窄屏、锁双方定位、慢日志、手动刷新、连续采样、120 次回看、失败保留、暂停和取消。');
} finally {
  await browser.close();
}

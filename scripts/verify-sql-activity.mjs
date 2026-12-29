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
    window.logRequests=[];
    window.historyRequests=[];
    window.retention={enabled:false,version:null,points:[],stale:false};
    const archiveState=()=>({enabled:retention.enabled,version:retention.version,stale:retention.stale,count:retention.points.length});
    const row=(session,seconds,state,operation='')=>({session,seconds,state,operation});
    const sample=(rows,lag=0)=>({sampledAt:Date.now()-lag,truncated:false,rows});
    window.nexusApi={sql:{
      onSlowLogProgress:fn=>{window.progress=fn;return ()=>{window.progress=null;};},
      slowLog:async req=>{
        window.logRequest=req;
        window.logRequests.push(structuredClone(req));
        window.progress({requestId:req.requestId,read:1048576,size:2097152});
        const range=req.window;
        const update={operation:'UPDATE',pattern:'UPDATE … SET … = ?',fingerprint:'def456',totalMs:20,maxMs:15,count:2,
          firstLine:15,slowestLine:32,firstAt:range?range.from:Date.UTC(2026,11,29,1),
          slowestAt:range?range.to-1:Date.UTC(2026,11,29,1,2),examined:5,sent:0,lockMs:0};
        const unknown={operation:'SELECT',pattern:'SELECT … FROM … WHERE … = ?',fingerprint:'abc123',totalMs:80,maxMs:80,
          count:1,firstLine:44,slowestLine:44,firstAt:null,slowestAt:null,examined:10000,sent:5,lockMs:3};
        const report={format:req.format,window:range,outsideWindow:range?2:0,unknownTime:1,
          count:range?2:3,size:1048576,lines:50,ignoredLines:2,totalMs:range?20:100,timingOnlyMs:0,
          issues:{metrics:1,encoding:0,large:0,statement:0,timing:0,json:0},examples:[{line:13,issue:'metrics'}],
          groups:range?[update]:[unknown,update]};
        if (range && window.atExclusiveEnd) update.slowestAt=range.to;
        if (window.logPending) return new Promise(resolve=>{
          // A cancelled IPC can still complete with a valid, different file.
          window.finishLog=value=>resolve(value===null?null:{...report,groups:[{...update,fingerprint:'badbad'}]});
        });
        return report;
      },
      executionOptions:async()=>({cancel:true,manual:true}),
      cancelQuery:async id=>{window.cancelled=id;},
      activityArchive:async req=>{
        window.historyRequests.push(req);
        if(req.sessionToken!=='a'.repeat(64)||req.database!=='sample'||req.connectionId!=='c')throw Error('范围不符');
        if(req.action!=='list'){
          if(req.version!==retention.version||window.changed)throw Error('本机采样记录已变化，请重新打开。');
          retention.enabled=req.action==='enable';
          retention.version=crypto.randomUUID();
          if(req.action==='clear')Object.assign(retention,{points:[],version:null,stale:false});
        }
        return {...archiveState(),points:structuredClone(retention.points)};
      },
      activity:async req=>{
        const offset=100*window.requests.length;
        window.requests.push({...req});
        if (window.mode==='pending') await new Promise(resolve=>{window.finishActivity=resolve;});
        if (window.mode==='offline') throw Error('连接已更换');
        const restricted=window.mode==='restricted';
        return {
          engine:dbType,database:req.database,sessionToken:'a'.repeat(64),archive:window.failArchive?null:archiveState(),
          queries:{...sample([row(offset+11,23,'执行中','UPDATE'),row(offset+8,1,'执行中','SELECT')],523),truncated:true},
          transactions:sample([row(offset+41,75,'事务内空闲'),row(offset+11,23,'等待锁')],247),
          locks:restricted ? {...sample([]),error:'请核对锁等待权限'} : sample([{...row(offset+11,19,'事务 ID 锁'),blocker:offset+41}],17),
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

async function verifyArchive(engine) {
  const {page,button}=await openPage(engine,true);
  const archive=page.getByRole('dialog',{name:'本机采样摘要',exact:true});
  const list=archive.getByRole('table',{name:'本机采样记录'});
  await button('开始连续采样').click();
  await button('本机摘要').click();
  await archive.getByText(/从下一次采样开始/).waitFor();
  await button('开启本库留存').click();
  await button('停止留存').waitFor();
  await button('返回诊断').click();
  await button('开始连续采样').waitFor();
  await advance(page,30000,1);
  const anchor=Date.parse('2026-12-28T23:00:00Z');
  await page.evaluate(at=>{
    retention.version=crypto.randomUUID();
    retention.points=Array.from({length:63},(_,i)=>({at:at-i*60000,queries:100,transactions:null,
      locks:i?0:2,maxWait:i?null:74,lowerBound:!i,limited:!i,truncated:['queries']}));
  },anchor);
  await button('本机摘要').click();
  await list.waitFor();
  const rows=list.locator('tbody tr');
  assert.equal(await rows.count(),50);
  assert.match(await rows.first().innerText(),/100\+.*不可用.*2.*≥74/s);
  await button('下一页').click();
  assert.equal(await rows.count(),13);
  await archive.getByLabel('只看锁等待').check();
  assert.equal(await rows.count(),1);
  assert.ok(await archive.evaluate(el=>el.scrollWidth<=el.clientWidth));
  await archive.getByLabel('慢日志时间范围').selectOption('15');
  await rows.first().getByRole('button').click();
  const log=page.getByRole('dialog',{name:'同一时段慢日志',exact:true});
  await log.waitFor();
  assert.deepEqual(await log.getByRole('group',{name:'核对时间范围'}).locator('time[datetime]').evaluateAll(
    all=>all.map(t=>Date.parse(t.dateTime))),[anchor,anchor-900000,anchor+900000]);
  await button('关闭日志').click();
  await button('停止留存').click();
  await button('开启本库留存').waitFor();
  await button('清除本库摘要').click();
  await button('取消清除').click();
  assert.equal(await rows.count(),1);
  await page.evaluate(()=>window.changed=true);
  await button('清除本库摘要').click();
  await button('确认清除').click();
  await archive.getByText(/采样记录已变化/).waitFor();
  await button('返回诊断').click();
  await page.evaluate(()=>window.changed=false);
  await button('本机摘要').click();
  await button('清除本库摘要').click();
  await button('确认清除').click();
  await archive.getByText(/从下一次采样开始/).waitFor();
  assert.equal(await list.count(),0);
  await button('返回诊断').click();
  await page.evaluate(()=>window.failArchive=true);
  await button('刷新诊断').click();
  await page.getByText(/本轮摘要未保存/).waitFor();
  await button('141').waitFor();
  for(const req of await page.evaluate(()=>historyRequests))assert.deepEqual(Object.keys(req).sort(),
    ['action','connectionId','database','sessionToken','version']);
  await page.close();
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

async function verifyLogRequest(page,engine,range) {
  const seen=await page.evaluate(()=>window.logRequests.map(req=>({
    keys:Object.keys(req).sort(),id:req.requestId,format:req.format,window:req.window,
  })));
  assert.ok(seen.length && seen.every(r=>r.id));
  assert.equal(new Set(seen.map(r=>r.id)).size,seen.length);
  const request=seen.at(-1);
  assert.deepEqual(request.keys,['format','requestId','window']);
  assert.equal(request.format,engine);
  assert.deepEqual(request.window,range);
}

async function verifyLogWindow(engine) {
  const {page,dialog,button}=await openPage(engine,true);
  const minutes=dialog.getByLabel('慢日志时间范围',{exact:true});
  assert.equal(await minutes.count(),0);
  await button('开始连续采样').click();
  await advance(page,10000,2);
  await button('141').waitFor();
  // Lock, query and transaction samples deliberately have different timestamps.
  const anchor=await page.evaluate(()=>Date.now()-17);
  await advance(page,10000,3);
  await button('241').waitFor();
  await button('采样记录 3').click();
  const record=dialog.getByRole('table',{name:'采样记录'}).locator('tbody tr').nth(1).getByRole('button');
  const iso=ms=>new Date(ms).toISOString();
  assert.equal(await record.locator('time').getAttribute('datetime'),iso(anchor));
  await record.click();
  await button('141').waitFor();
  assert.equal(await minutes.inputValue(),'5');
  assert.deepEqual(await minutes.locator('option').evaluateAll(all=>all.map(o=>o.value)),['1','5','15']);
  const log=page.getByRole('dialog',{name:'同一时段慢日志',exact:true});
  const groups=log.getByRole('table',{name:'慢日志指纹'});
  for (const n of [5,1,15]) {
    const range={from:anchor-n*60000,to:anchor+n*60000};
    await minutes.selectOption(String(n));
    await button('核对同一时段慢日志').click();
    await log.waitFor();
    const format=log.getByLabel('日志格式');
    assert.ok(await format.isDisabled());
    assert.equal(await format.inputValue(),engine);
    const checkRange=async()=>{
      const scope=log.getByRole('group',{name:'核对时间范围'});
      const times=await scope.locator('time[datetime]').evaluateAll(all=>all.map(t=>t.dateTime));
      assert.deepEqual(times,[anchor,range.from,range.to].map(iso));
      const text=await scope.innerText();
      for(const hint of ['本机时间','含起点，不含终点','时间接近不代表因果关系']) assert.ok(text.includes(hint));
    };
    await checkRange();
    await button('选择慢日志文件').click();
    await groups.waitFor();
    await verifyLogRequest(page,engine,range);
    assert.deepEqual((await groups.getByRole('columnheader').allTextContents()).slice(-2),['首条时间 / 行号','最慢时间 / 行号']);
    const checkResult=async()=>{
      await checkRange();
      const text=await log.innerText();
      assert.match(text,/范围外 2 条/);
      assert.match(text,/时间未知 1 条/);
      const row=groups.locator('tbody tr');
      assert.equal(await row.count(),1);
      assert.match(await row.innerText(),/def456/);
      const cells=row.locator('td');
      for(const [position,time,line] of [[-2,range.from,15],[-1,range.to-1,32]]) {
        const cell=cells.nth(position);
        assert.equal(await cell.locator('time').getAttribute('datetime'),iso(time));
        assert.ok((await cell.innerText()).includes('第 '+line+' 行'));
      }
    };
    await checkResult();
    if(n===1) {
      await page.evaluate(()=>window.logPending=true);
      await button('另选慢日志').click();
      await log.getByText(/已读取 1 MiB/).waitFor();
      await verifyLogRequest(page,engine,range);
      await button('取消读取').click();
      assert.equal(await page.evaluate(()=>window.cancelled===window.logRequest.requestId),true);
      await page.evaluate(()=>{window.logPending=false;window.finishLog();});
      await log.getByText(/本次分析已取消/).waitFor();
      await checkResult();
    }
    if(n===15) {
      // The included from and to-1 above are valid, but to itself is outside.
      await page.evaluate(()=>window.atExclusiveEnd=true);
      await button('另选慢日志').click();
      await log.getByText(/慢日志报告与所选格式或时间范围不符/).waitFor();
      await verifyLogRequest(page,engine,range);
      await checkResult();
      await page.evaluate(()=>window.atExclusiveEnd=false);
    }
    await button('关闭日志').click();
    await log.waitFor({state:'detached'});
    await advance(page,30000,3);
    await dialog.getByText(/连续采样已暂停/).waitFor();
    await button('开始连续采样').waitFor();
    assert.equal(await record.getAttribute('aria-pressed'),'true');
    assert.equal(await record.locator('time').getAttribute('datetime'),iso(anchor));
    assert.equal(await minutes.inputValue(),String(n));
    await dialog.getByRole('table',{name:'锁等待'}).getByRole('button',{name:'141',exact:true}).waitFor();
  }
  // Whole-file analysis must not inherit the last filter, even during historical review.
  await button('历史慢日志').click();
  const whole=page.getByRole('dialog',{name:'历史慢日志',exact:true});
  await whole.waitFor();
  assert.equal(await whole.getByRole('group',{name:'核对时间范围'}).count(),0);
  assert.ok(await whole.getByLabel('日志格式').isEnabled());
  await button('选择慢日志文件').click();
  await whole.getByRole('table',{name:'慢日志指纹'}).waitFor();
  await verifyLogRequest(page,engine,null);
  await button('关闭日志').click();
  await whole.waitFor({state:'detached'});
  assert.equal(await page.evaluate(()=>window.logRequests.length),6);
  await verifyRequests(page,3);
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
    await verifyLogRequest(page,engine,null);
    const unknown=history.locator('tbody tr').filter({hasText:'abc123'});
    assert.equal(await unknown.count(),1);
    assert.equal(await unknown.locator('time').count(),0);
    assert.match(await unknown.innerText(),/时间未知/);
    assert.match(await unknown.innerText(),/第 44 行/);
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
  for (const engine of ['mysql','postgresql']) await verifyArchive(engine);
  for (const engine of ['mysql','postgresql']) await verifyLogWindow(engine);
  await verifyRetention();
  await verifyVisibility();
  for (const action of ['close','switch','disconnect']) await verifyCancel(action);
  assert.deepEqual(errors,[]);
  console.log('SQL 会话诊断通过。覆盖双主题、窄屏、锁双方定位、全文件和历史采样时段慢日志、手动刷新、连续采样、120 次回看、失败保留、暂停和取消。');
} finally {
  await browser.close();
}

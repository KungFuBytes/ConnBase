// Real CodeMirror + desktop React components against a disposable, deterministic bridge.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { build } from 'esbuild';
import { build as buildStyles } from 'vite';

const fixture = await build({
  stdin: {loader:'tsx', resolveDir:process.cwd(), contents:`
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { SqlQueryTab } from './src/renderer/components/workbench/SqlQueryTab';
    import { TabBar } from './src/renderer/components/layout/TabBar';
    import { useAppStore } from './src/renderer/store/useAppStore';
    const store = useAppStore.getState();
    const db = name=>({name,tables:[{name:'items',type:'table'},{name:'stale',type:'table'}]});
    useAppStore.setState({
      settings:{...store.settings, theme:'dark', confirmBeforeDestructive:true},
      connections:[{id:'c',name:'isolated',env:'prod',type:'sqlite'}],
      sqlTrees:{c:{databases:[db('first'),db('second')]}},
      tableStructures:{'c::first::::items':{database:'first',table:'items',columns:[{name:'one'}]},
        'c::second::::stale':{database:'first',table:'stale',columns:[{name:'wrong_database'}]},
        'c::second::::items':{database:'second',table:'items',columns:[{name:'two',type:'VARCHAR',primaryKey:true}]}},
    });
    const tab={id:'sql',kind:'sql-query',connectionId:'c',dbType:'sqlite',database:'first',initialSql:"SELECT 'a;b';\\nDELETE FROM t;"};
    const calls=window.calls=[];
    window.state=useAppStore.getState;
    window.saves=[];
    window.released=[];
    useAppStore.setState({tabs:[{...tab,title:'Draft'}],activeTabId:tab.id,selectedConnectionId:'c'});
    function result(sql,rows){
      return {results:[{sql,columns:Object.keys(rows[0]).map(name=>({name})),rows,rowCount:rows.length,durationMs:23}],totalDurationMs:23,hasError:false};
    }
    window.nexusApi={
      window:{
        reportGridDrafts:v=>{window.pending=v;},
        onReviewGridDrafts:fn=>{window.review=fn;return ()=>{};},
        close:async()=>{window.didClose=true;},
      },
      sql:{
        openScript:async()=>({file:{name:'local.sql',id:'local'},text:'SELECT :id AS id, :name AS msg, :id AS repeated'}),
        saveScript:async(id,text)=>{
          if (window.conflict && id) throw Error('文件已被其他应用更改');
          window.saves.push([id,text]);
          return {name:'saved.sql',id:id??'new'};
        },
        releaseScript:async id=>{window.released.push(id);},
        executionOptions:async()=>({cancel:true,manual:true,bound:true}),
        previewDml:async req=>{
          window.impact=req;
          return {kind:'UPDATE',target:req.database+'.items',production:true,readOnly:true,matched:1,rows:[['1','old']],
            columns:[{name:'id',primaryKey:true},{name:'two',proposed:req.params[0].value}],omittedColumns:0,unfiltered:false};
        },
        beginTransaction:async()=>'unique-token',
        finishTransaction:async(token,commit)=>{
          if(commit && window.decline)throw Error('已取消生产环境写入。');
          calls.push(['finish',token,commit]);
        },
        transactionActive:async()=>true,
        executeTransaction:async(token,sql)=>{
          if(window.decline)throw Error('已取消生产环境写入。');
          calls.push(['tx',token,sql]);return result(sql,[{id:7}]);
        },
        executeQuery:async(id,sql,db,requestId,params)=>{
          calls.push(['execute',sql,db,...(params?[params]:[])]);
          if (sql.includes('repeated')) {
            const res=result(sql,[{id:3}]);res.hasError=true;res.results[0].error='echo '+sql;return res;
          }
          return result(sql,Array.from({length:200000},(_,i)=>({id:i+1,label:'row-'+(i+1)})));
        },
        explainQuery:async(id,sql,db)=>{ calls.push(['plan',sql,db]);return result('EXPLAIN QUERY PLAN '+sql,[{id:1,parent:0,detail:'SCAN t'}]); },
      },
      workspace:{addHistory:async x=>x,getHistory:async()=>window.state().history},
      io:{onProgress:()=>()=>{},cancelJob:async()=>{},exportData:async req=>{window.sent=req;return {success:true};}},
    };
    function App(){
      const tabs=useAppStore(s=>s.tabs);
      const active=useAppStore(s=>s.activeTabId);
      return <><TabBar/>{tabs.map(t=><div key={t.id} style={{height:'calc(100vh - 36px)',display:t.id===active?'block':'none'}}>
        <SqlQueryTab tab={t}/></div>)}</>;
    }
    createRoot(document.getElementById('root')).render(<App/>);
  `},bundle:true,write:false,loader:{'.css':'empty'},define:{'process.env.NODE_ENV':'"production"'}
});
const style = await buildStyles({logLevel:'error',build:{write:false,rollupOptions:{input:'src/renderer/index.css'}}});
const browser = await chromium.launch();
async function verifyEditor() {
  const page = await browser.newPage({viewport:{width:1050,height:650}});
  const errors = [];
  page.setDefaultTimeout(8000);
  page.on('pageerror', e=>errors.push(e.message));
  await page.route('http://localhost/', route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html><body><div id="root" style="height:100vh"></div></body></html>'}));
  await page.goto('http://localhost/');
  await page.addStyleTag({content:style.output.find(entry=>entry.fileName.endsWith('.css')).source});
  await page.addScriptTag({content:fixture.outputFiles[0].text});
  const button=name=>page.getByRole('button',{name,exact:true});
  const editor=page.locator('.cm-content').first();
  const replace=async sql=>{
    await editor.focus();
    await page.keyboard.press('Control+a');
    await page.keyboard.insertText(sql);
  };
  if (process.argv.includes('--semantics')) {
    await page.getByLabel('当前数据库').selectOption('second');
    await verifyLocalChecks(page,editor,replace);
    assert.deepEqual(await page.evaluate(()=>window.calls),[]);
    assert.deepEqual(errors,[]);
    console.log('SQL scopes, local diagnostics and interactive disambiguation OK without query execution');
    return;
  }
  await editor.focus();
  await page.keyboard.press('Control+Home');
  await page.keyboard.press('Control+Enter');
  await page.getByText('row-1',{exact:true}).first().waitFor();
  assert.deepEqual(await page.evaluate(()=>window.calls),[['execute',"SELECT 'a;b'",'first']]);
  assert.ok(await page.locator('tbody tr').count()<70);
  await page.getByRole('table').evaluate(t=>t.parentElement.scrollTop=t.parentElement.scrollHeight);
  await page.getByText('row-200000',{exact:true}).waitFor();
  await page.getByLabel('筛选当前结果').fill('row-199999');
  await page.getByText('1 / 200000 行',{exact:true}).waitFor();
  await page.getByLabel('选择第 199999 行').check();
  await button('导出结果').click();
  await page.getByRole('dialog').getByRole('button',{name:/导出/}).last().click();
  await page.waitForFunction(()=>!!window.sent);
  assert.deepEqual(await page.evaluate(()=>[window.sent.scope,window.sent.rows]),['selected',[{id:199999,label:'row-199999'}]]);
  await button('执行计划').click();
  await page.getByRole('list',{name:'执行计划步骤'}).waitFor();
  await button('固定结果').click();
  await button('固定 1 (1)').waitFor();
  assert.deepEqual(await page.evaluate(()=>window.calls.at(-1)),['plan',"SELECT 'a;b'",'first']);
  await button('原始计划').click();
  await page.getByText('SCAN t',{exact:true}).waitFor();
  await button('取消固定').click();
  await page.getByLabel('当前数据库').selectOption('second');
  assert.equal(await page.getByRole('table').count(),0);
  await editor.focus();
  await page.keyboard.press('Control+Home');
  await page.keyboard.press('Shift+End');
  await page.keyboard.press('Control+Enter');
  await page.waitForFunction(()=>window.calls.length===3);
  assert.deepEqual(await page.evaluate(()=>window.calls.at(-1)),['execute',"SELECT 'a;b';",'second']);
  // Production authorization is enforced by main IPC and covered by verify-sql-ipc.mjs.
  await page.getByText('生产环境',{exact:true}).waitFor();
  await page.keyboard.press('Control+Shift+Enter');
  await page.waitForFunction(()=>window.calls.length===4);
  assert.equal((await page.evaluate(()=>window.calls.at(-1)))[1],"SELECT 'a;b';\nDELETE FROM t;");
  await page.setViewportSize({width:720,height:480});
  await page.evaluate(()=>document.documentElement.dataset.theme='dark');
  await button('执行计划').scrollIntoViewIfNeeded();
  await button('手动事务').click();
  await button('回滚').waitFor();
  assert.ok(await page.getByLabel('当前数据库').isDisabled());
  assert.ok(await button('运行全部').isDisabled());
  assert.ok(await button('影响预览').isDisabled());
  await editor.focus();
  await page.keyboard.press('Control+Home');
  await page.keyboard.press('Control+Enter');
  await page.waitForFunction(()=>window.calls.length===5);
  assert.deepEqual(await page.evaluate(()=>window.calls.at(-1)),['tx','unique-token',"SELECT 'a;b'"]);
  await page.evaluate(()=>{window.decline=true;});
  await button('提交事务').click();
  await page.waitForFunction(()=>window.state().toasts.some(entry=>entry.title.includes('仍可继续')));
  await editor.focus();
  await page.keyboard.press('Control+Enter');
  await page.waitForFunction(()=>window.state().toasts.some(entry=>entry.title.includes('语句未执行')));
  assert.ok(await page.evaluate(()=>window.state().tabs[0].transactionOpen));
  await page.evaluate(()=>{window.decline=false;});
  await button('回滚').click();
  await button('手动事务').waitFor();
  assert.deepEqual(await page.evaluate(()=>window.calls.at(-1)),['finish','unique-token',false]);
  await verifyLocalChecks(page,editor,replace);
  await replace('UPDATE items SET two=:next WHERE id=1');
  await button('影响预览').click();
  await page.getByLabel('next 值').fill('future');
  await button('只读预览').click();
  const impact=page.getByRole('dialog',{name:'只读影响预览'});
  await impact.getByText('匹配 1 行').waitFor();
  assert.match(await impact.innerText(),/old[\s\S]*future/);
  assert.equal(await impact.getByRole('button',{name:/执行|提交|运行/}).count(),0);
  assert.deepEqual(await page.evaluate(()=>[window.impact.sql,window.impact.database,window.calls.length]),
    ['UPDATE items SET two=:next WHERE id=1','second',6]);
  await button('关闭预览').click();
  await replace("SELECT 'a;b';\nDELETE FROM t;");
  assert.equal(await page.evaluate(()=>window.calls.length),6);
  await editor.focus();
  await page.keyboard.press('Control+o');
  await button('关闭标签页 local.sql').waitFor();
  assert.equal(await page.evaluate(()=>window.calls.length),6);
  const opened=page.locator('.cm-content:visible');
  await opened.focus();
  await page.keyboard.press('Control+Enter');
  await page.getByRole('dialog',{name:'填写 SQL 参数'}).waitFor();
  assert.equal(await page.getByLabel('id 类型').count(),1);
  await page.getByLabel('id 类型').selectOption('number');
  await page.getByLabel('id 值').fill('1 OR 1');
  await page.getByLabel('name 值').fill("O'Neil; --");
  await button('确认运行').click();
  await page.getByRole('alert').waitFor();
  assert.equal(await page.evaluate(()=>window.calls.length),6);
  await page.getByLabel('id 值').fill('3');
  await button('确认运行').click();
  await page.getByText(/数据库错误可能包含/).waitFor();
  const bound=await page.evaluate(()=>window.calls.at(-1));
  assert.equal(bound[1],'SELECT :id AS id, :name AS msg, :id AS repeated');
  assert.deepEqual(bound[3],[{name:'id',type:'number',value:'3'},{name:'name',type:'text',value:"O'Neil; --"}]);
  const last=await page.evaluate(()=>window.state().history[0]);
  assert.equal(last.statement,'SELECT :id AS id, :name AS msg, :id AS repeated');
  assert.doesNotMatch(JSON.stringify(last),/CAST|4f27|Neil|echo/);
  await page.evaluate(()=>document.documentElement.dataset.theme='light');
  await opened.focus();
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText(' -- edit');
  await page.getByTitle('脚本尚未保存').waitFor();
  await button('关闭标签页 local.sql').click();
  await page.getByRole('dialog',{name:'脚本尚未保存'}).waitFor();
  assert.equal(await button('取消').evaluate(el=>el===document.activeElement),true);
  await page.keyboard.press('Escape');
  await opened.focus();
  await page.keyboard.press('Control+s');
  await button('关闭标签页 saved.sql').waitFor();
  assert.deepEqual(await page.evaluate(()=>window.saves),[['local',last.statement+' -- edit']]);
  assert.equal(await page.evaluate(()=>window.pending),false);
  await opened.focus();
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText(' 2');
  await page.evaluate(()=>{window.conflict=true;window.review('window');});
  await button('保存并继续').click();
  await page.getByText('文件已被其他应用更改').waitFor();
  assert.ok(!await page.evaluate(()=>window.didClose));
  await page.getByRole('dialog').getByRole('button',{name:'另存为'}).click();
  await page.waitForFunction(()=>window.didClose);
  assert.deepEqual(await page.evaluate(()=>window.saves.at(-1)),[null,last.statement+' -- edit 2']);
  assert.ok(await page.evaluate(()=>window.released.includes('local')));
  assert.deepEqual(errors,[]);
  console.log('CodeMirror execution, local alias hints, diagnostics, plans, production guard, 200k rows, named parameters and script conflict recovery OK');
}

async function verifyLocalChecks(page,editor,replace) {
  const hints=async text=>{
    const sql=text.replace('|','');
    await replace(sql);
    const offset=text.indexOf('|');
    const left=offset>sql.length/2;
    await page.keyboard.press(left?'End':'Home');
    for (let i=0;i<(left?sql.length-offset:offset);i++) await page.keyboard.press(left?'ArrowLeft':'ArrowRight');
    await page.keyboard.press('Control+Space');
    return sql;
  };
  const labels=page.locator('.cm-completionLabel');
  const details=page.locator('.cm-completionDetail');
  await hints('SELECT t.| FROM items AS t');
  await labels.filter({hasText:/^two$/}).first().waitFor();
  assert.equal(await labels.filter({hasText:/^one$/}).count(),0);
  await details.filter({hasText:/items.*VARCHAR.*主键/}).first().waitFor();
  await page.keyboard.press('Escape');
  const sql=await hints('WITH items AS (SELECT i.two AS amount FROM second.items i) SELECT t.| FROM items t');
  await labels.filter({hasText:/^amount$/}).first().waitFor();
  assert.equal(await labels.filter({hasText:/^(one|two)$/}).count(),0);
  await page.keyboard.press('Escape');
  assert.equal(await editor.textContent(),sql);
  await hints('SELECT two| FROM items a JOIN items b ON a.two=b.two');
  await details.filter({hasText:/a\.two/}).first().waitFor();
  await details.filter({hasText:/b\.two/}).first().waitFor();
  await page.getByRole('button',{name:/本地检查.*多个对象/}).waitFor();
  await details.filter({hasText:/b\.two/}).first().click();
  assert.equal(await editor.textContent(),'SELECT "b"."two" FROM items a JOIN items b ON a.two=b.two');
  await replace('SELECT t.missing FROM items AS t');
  const warning=page.getByRole('button',{name:/本地检查.*第 1 行.*items.*missing/});
  await warning.click();
  assert.ok(await editor.evaluate(el=>el===document.activeElement));
  await replace('SELECT t.missing FROM not_loaded AS t; SELECT s.missing FROM stale s');
  await page.waitForTimeout(500);
  assert.equal(await page.getByRole('button',{name:/本地检查/}).count(),0);
}
try { await verifyEditor(); } finally { await browser.close(); }

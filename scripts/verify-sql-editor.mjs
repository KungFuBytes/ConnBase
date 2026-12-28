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
    import { useAppStore } from './src/renderer/store/useAppStore';
    const store = useAppStore.getState();
    const db = name=>({name,tables:[{name:'items',type:'table'}]});
    useAppStore.setState({
      settings:{...store.settings, theme:'dark', confirmBeforeDestructive:true},
      connections:[{id:'c',name:'isolated',env:'prod',type:'sqlite'}],
      sqlTrees:{c:{databases:[db('first'),db('second')]}},
      tableStructures:{'c::first::::items':{columns:[{name:'one'}]},'c::second::::items':{columns:[{name:'two'}]}},
    });
    const tab={id:'sql',kind:'sql-query',connectionId:'c',dbType:'sqlite',database:'first',initialSql:"SELECT 'a;b';\\nDELETE FROM t;"};
    const calls=window.calls=[];
    function result(sql,rows){
      return {results:[{sql,columns:Object.keys(rows[0]).map(name=>({name})),rows,rowCount:rows.length,durationMs:23}],totalDurationMs:23,hasError:false};
    }
    window.nexusApi={
      sql:{
        executionOptions:async()=>({cancel:true,manual:true}),
        beginTransaction:async()=>'unique-token',
        finishTransaction:async(token,commit)=>{ calls.push(['finish',token,commit]); },
        transactionActive:async()=>true,
        executeTransaction:async(token,sql)=>{calls.push(['tx',token,sql]);return result(sql,[{id:7}]);},
        executeQuery:async(id,sql,db)=>{ calls.push(['execute',sql,db]); return result(sql,Array.from({length:200000},(_,i)=>({id:i+1,label:'row-'+(i+1)}))); },
        explainQuery:async(id,sql,db)=>{ calls.push(['plan',sql,db]);return result('EXPLAIN QUERY PLAN '+sql,[{id:1,parent:0,detail:'SCAN t'}]); },
      },
      workspace:{addHistory:async x=>x},
      io:{exportData:async req=>{window.sent=req;return {success:true};}},
    };
    createRoot(document.getElementById('root')).render(<SqlQueryTab tab={tab}/>);
  `},bundle:true,write:false,loader:{'.css':'empty'},define:{'process.env.NODE_ENV':'"production"'}
});
const style = await buildStyles({logLevel:'error',build:{write:false,rollupOptions:{input:'src/renderer/index.css'}}});
const browser = await chromium.launch();
try {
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
  let confirmation='';
  page.once('dialog',async dialog=>{confirmation=dialog.message();await dialog.dismiss();});
  await page.keyboard.press('Control+Shift+Enter');
  assert.match(confirmation,/生产环境.*second/);
  assert.equal(await page.evaluate(()=>window.calls.length),3);
  page.once('dialog',dialog=>dialog.accept());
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
  await editor.focus();
  await page.keyboard.press('Control+Home');
  await page.keyboard.press('Control+Enter');
  await page.waitForFunction(()=>window.calls.length===5);
  assert.deepEqual(await page.evaluate(()=>window.calls.at(-1)),['tx','unique-token',"SELECT 'a;b'"]);
  await button('回滚').click();
  await button('手动事务').waitFor();
  assert.deepEqual(await page.evaluate(()=>window.calls.at(-1)),['finish','unique-token',false]);
  assert.deepEqual(errors,[]);
  console.log('CodeMirror execution, plan/raw views, production guard, 200k virtual rows and selection export OK');
} finally { await browser.close(); }

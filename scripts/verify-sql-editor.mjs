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
    import { useAppStore,structureCacheKey } from './src/renderer/store/useAppStore';
    const store = useAppStore.getState();
    const db = name=>({name,tables:[{name:'items',type:'table'},{name:'stale',type:'table'}]});
    useAppStore.setState({
      settings:{...store.settings, theme:'dark', confirmBeforeDestructive:true},
      connections:[{id:'c',name:'isolated',env:'prod',type:'sqlite'}],
      statuses:{c:{status:'connected',connectionId:'c'}},
      sqlTrees:{c:{databases:[db('first'),db('second')]}},
      tableStructures:{[structureCacheKey('c','first','items')]:{database:'first',table:'items',columns:[{name:'one'}]},
        [structureCacheKey('c','second','stale')]:{database:'first',table:'stale',columns:[{name:'wrong_database'}]},
        [structureCacheKey('c','second','items')]:{database:'second',table:'items',columns:[{name:'two',type:'VARCHAR',primaryKey:true}]}},
    });
    const tab={id:'sql',kind:'sql-query',connectionId:'c',dbType:'sqlite',database:'first',initialSql:"SELECT 'a;b';\\nDELETE FROM t;"};
    const calls=window.calls=[];
    window.state=useAppStore.getState;
    window.setState=useAppStore.setState;
    window.cacheKey=structureCacheKey;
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
            columns:[{name:'id',primaryKey:true},{name:'two',primaryKey:false,proposed:[req.params[0].value],computed:false}],omittedColumns:0,unfiltered:false};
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
async function verifyEditor(boundEdit=false) {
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
  if (boundEdit) {
    await verifyBoundEdit(page,replace);
    assert.deepEqual(errors,[]);
    await page.close();
    console.log('Bound SELECT editing, masked history, pin and read-only guards, snapshot-only edit requests OK');
    return;
  }
  if (process.argv.includes('--temporary-write')) {
    await verifyTemporaryWrite(page,editor,replace);
    assert.deepEqual(errors,[]);
    console.log('Temporary SQL authorization, isolated execution, review, revocation and stale responses OK');
    return;
  }
  if (process.argv.includes('--semantics')) {
    await page.getByLabel('当前数据库').selectOption('second');
    await verifyLocalChecks(page,editor,replace);
    assert.deepEqual(await page.evaluate(()=>window.calls),[]);
    assert.deepEqual(errors,[]);
    console.log('SQL scopes, same-connection MySQL database joins and interactive disambiguation OK without query execution');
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
  await verifyInsertPreview(page,replace,impact);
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
  console.log('CodeMirror execution, local alias hints, diagnostics, plans, INSERT/UPDATE/DELETE previews, production guard, 200k rows, named parameters and script conflict recovery OK');
}

async function verifyInsertPreview(page,replace,impact) {
  const button=name=>page.getByRole('button',{name,exact:true});
  const preview=button('影响预览');
  const template="INSERT INTO items (id, name, label, amount, active, note) VALUES " +
    "('0007', :name, 'NULL', -3.20, TRUE, NULL), ('0008', '', :description, 0, FALSE, 'x')";
  const secret="O'Brien_preview_98";
  const long='🧪'.repeat(512);
  const previous=await page.evaluate(()=>{
    const io=window.insert={requests:[],cancels:[],history:[],slow:false};
    const {sql,workspace}=window.nexusApi;
    const restore={...sql};
    const add=workspace.addHistory;
    workspace.addHistory=async x=>{io.history.push(x);return add(x);};
    io.restore=()=>{Object.assign(sql,restore);workspace.addHistory=add;};
    sql.cancelQuery=async id=>io.cancels.push(id);
    sql.previewDml=async req=>{
      io.requests.push(req);
      const base={target:req.database+'.items',production:true,readOnly:true};
      if (io.slow) await new Promise(resolve=>{io.finish=resolve;});
      const column=(name,primaryKey=false)=>({name,primaryKey});
      if (req.sql.startsWith('DELETE')) return {...base,kind:'DELETE',matched:2,unfiltered:true,
        columns:[column('id',true)],rows:[['1'],['2']],omittedColumns:0};
      const cell=(type,value,truncated=false)=>({type,value,truncated});
      const text=value=>cell('text',value);
      if (!req.params.length) return {...base,kind:'INSERT',columns:[column('id',true)],omittedColumns:5,
        proposedRows:21,rows:Array.from({length:20},(_,i)=>[cell('number',String(i+1))])};
      const [name,description]=req.params;
      return {...base,kind:'INSERT',proposedRows:2,omittedColumns:1,
        columns:[column('id',true),...['name','label','amount','active','note'].map(n=>column(n))],
        rows:[[text('0007'),text(name.value),text('NULL'),cell('number','-3.20'),cell('boolean','TRUE'),cell('null',null)],
          [text('0008'),text(''),cell('text',Array.from(description.value).slice(0,512).join(''),true),
            cell('number','0'),cell('boolean','FALSE'),text('x')]]};
    };
    return window.state().history;
  });
  await page.setViewportSize({width:390,height:540});
  await page.evaluate(()=>{document.documentElement.dataset.cbTheme='dark';});
  await replace(template);
  assert.match(await preview.getAttribute('title'),/INSERT/);
  await preview.click();
  const params=page.getByRole('dialog',{name:'填写 SQL 参数'});
  await params.getByText(/拟写值.*参数值/).waitFor();
  await params.getByLabel('name 值').fill(secret);
  await params.getByLabel('description 值').fill(long+'hidden-tail');
  await button('只读预览').click();
  await impact.getByText('拟新增 2 行').waitFor();
  const body=await impact.innerText();
  for (const label of ['生产环境','只读连接','second.items','未执行 INSERT','不检查唯一键冲突','类型转换','未指定 1 列'])
    assert.ok(body.includes(label),label);
  assert.doesNotMatch(body,/匹配|已执行|执行成功|hidden-tail|没有 WHERE/);
  assert.equal(await impact.getByRole('button',{name:/执行|提交|运行/}).count(),0);
  assert.equal(await impact.locator('pre').textContent(),template);
  const table=impact.getByRole('table',{name:'拟新增样本'});
  assert.deepEqual((await table.getByRole('columnheader').allTextContents()).slice(1),
    ['id · 主键','name','label','amount','active','note']);
  const rows=table.locator('tbody tr');
  const cell=(row,col)=>rows.nth(row).locator('td').nth(col);
  assert.equal(await rows.count(),2);
  assert.match(await cell(0,1).innerText(),/'0007'.*文本/s);
  assert.match(await cell(0,2).innerText(),/'O''Brien_preview_98'/);
  assert.match(await cell(0,3).innerText(),/'NULL'.*文本/s);
  assert.match(await cell(0,4).innerText(),/-3\.20.*数值/s);
  assert.match(await cell(0,5).innerText(),/TRUE.*布尔/s);
  assert.equal(await cell(0,6).innerText(),'NULL');
  assert.match(await cell(1,2).innerText(),/''.*空文本/s);
  assert.ok((await cell(1,3).innerText()).includes("'" + long + "'"));
  assert.match(await cell(1,3).innerText(),/已截断/);
  const fits=()=>impact.evaluate(el=>[el,el.querySelector('.cbui-dialog-body')].every(n=>n.scrollWidth<=n.clientWidth));
  assert.ok(await fits());
  assert.ok(await button('关闭预览').evaluate(el=>el===document.activeElement));
  await page.keyboard.press('Escape');
  await impact.waitFor({state:'hidden'});
  const {requestId,...request}=await page.evaluate(()=>window.insert.requests[0]);
  assert.ok(requestId);
  assert.deepEqual(request,{connectionId:'c',database:'second',sql:template,params:[
    {name:'name',type:'text',value:secret},{name:'description',type:'text',value:long+'hidden-tail'},
  ]});
  await page.evaluate(()=>{document.documentElement.dataset.cbTheme='light';});
  const batch='INSERT INTO items (id) VALUES '+Array.from({length:21},(_,i)=>'('+(i+1)+')').join(', ');
  await replace(batch);
  await preview.click();
  await impact.getByText('拟新增 21 行').waitFor();
  assert.equal(await rows.count(),20);
  assert.match(await impact.innerText(),/前 20 行/);
  assert.ok(await fits());
  await button('关闭预览').click();
  await replace('DELETE FROM items');
  await preview.click();
  await impact.getByText('匹配 2 行').waitFor();
  assert.match(await impact.innerText(),/没有 WHERE 条件/);
  assert.equal(await impact.getByRole('table',{name:'匹配样本'}).locator('tbody tr').count(),2);
  await button('关闭预览').click();
  await replace(batch);
  await page.evaluate(()=>{window.insert.slow=true;});
  for (const event of ['cancel','switch','reconnect']) {
    await preview.click();
    await button('取消查询').waitFor();
    const current=page.getByLabel('当前数据库');
    assert.ok(await current.isDisabled());
    if (event==='cancel') await button('取消查询').click();
    if (event==='switch') {
      // The picker is disabled during a request. Force its change event to cover a late response anyway.
      await current.evaluate(el=>{el.value='first';el.dispatchEvent(new Event('change',{bubbles:true}));});
      assert.equal(await current.inputValue(),'first');
    }
    if (event==='reconnect') await page.evaluate(()=>window.setState({statuses:{c:{status:'connected',connectionId:'c'}}}));
    await page.evaluate(()=>window.insert.finish());
    await button('取消查询').waitFor({state:'hidden'});
    assert.equal(await impact.count(),0);
  }
  assert.ok(await page.evaluate(()=>window.insert.cancels.includes(window.insert.requests[3].requestId)));
  await page.getByLabel('当前数据库').selectOption('second');
  assert.deepEqual(await page.evaluate(()=>window.state().history),previous);
  assert.deepEqual(await page.evaluate(()=>window.insert.history),[]);
  assert.doesNotMatch(await page.evaluate(()=>JSON.stringify([window.state().toasts,window.state().history])),/Brien_preview|hidden-tail/);
  await page.evaluate(()=>window.insert.restore());
  await page.setViewportSize({width:720,height:480});
}

async function verifyBoundEdit(page,replace) {
  const template='SELECT id, label FROM items WHERE tenant = :tenant AND id >= :start ORDER BY id';
  const filter="binding_probe_9F15' ; --";
  const button=name=>page.getByRole('button',{name,exact:true});
  const dialog=name=>page.getByRole('dialog',{name,exact:true});
  await page.evaluate(()=>{
    const test=window.boundEdit={queries:[],prepared:[],submitted:[],history:[]};
    const {sql,workspace}=window.nexusApi;
    workspace.addHistory=async entry=>{test.history.push(structuredClone(entry));return entry;};
    sql.executeQuery=async(id,text,database,requestId,params)=>{
      test.queries.push({id,text,database,params});
      // Even if a connector echoes a predicate value in its diagnostics, only the template may survive.
      const echo='driver echoed '+params[0].value;
      const failed=test.queries.length===1;
      const rows=failed?[]:[{id:7,label:'other-row'},{id:8,label:'before-edit'}];
      return {hasError:failed,totalDurationMs:4,results:[{
        sql:echo,error:failed?echo:undefined,message:echo,durationMs:4,
        rows,columns:[{name:'id'},{name:'label'}],rowCount:rows.length,
        snapshotSource:failed?undefined:'host-snapshot',
      }]};
    };
    sql.prepareQueryEdit=async(...args)=>{
      test.prepared.push(args);
      return {token:'host-approval',target:'isolated / first / items',production:true,keys:[{name:'id',value:8}],
        fields:[{name:'label',value:'before-edit',kind:'text',type:'TEXT',nullable:true}]};
    };
    sql.applyQueryEdit=async(...args)=>{test.submitted.push(args);};
  });
  const run=async()=>{
    await button('运行').click();
    const prompt=dialog('填写 SQL 参数');
    await prompt.getByLabel('tenant 值').fill(filter);
    await prompt.getByLabel('start 类型').selectOption('number');
    await prompt.getByLabel('start 值').fill('7');
    await prompt.getByRole('button',{name:'确认运行'}).click();
  };
  await replace(template);
  await run();
  await page.getByText(/数据库错误可能包含参数值/).waitFor();
  assert.doesNotMatch(await page.locator('body').innerText(),/binding_probe_9F15|driver echoed/);
  await run();
  await page.getByText('before-edit',{exact:true}).waitFor();
  const current=button('结果 1 (2)');
  assert.equal(await current.getAttribute('title'),template);
  await button('固定结果').click();
  const pinned=button('固定 1 (2)');
  assert.equal(await pinned.getAttribute('title'),template);
  await pinned.click();
  const second=page.getByLabel('选择第 2 行',{exact:true});
  await second.check();
  await page.getByText('固定结果只读',{exact:true}).waitFor();
  assert.equal(await button('编辑此行').count(),0);
  await current.click();
  await page.getByLabel('筛选当前结果').fill('before-edit');
  await page.getByText('1 / 2 行',{exact:true}).waitFor();
  await second.check();
  const readOnly=value=>page.evaluate(value=>window.setState(s=>({
    connections:s.connections.map(c=>({...c,readOnly:value})),
  })),value);
  await readOnly(true);
  await page.getByText('连接只读',{exact:true}).waitFor();
  assert.equal(await button('编辑此行').count(),0);
  assert.deepEqual(await page.evaluate(()=>window.boundEdit.prepared),[]);
  await readOnly(false);
  await button('编辑此行').click();
  const edit=dialog('编辑查询结果');
  await edit.getByText(/主键 · id = 8/).waitFor();
  await edit.getByLabel('label',{exact:true}).fill('after-edit');
  await button('核对变更').click();
  const review=dialog('核对单行修改');
  assert.match(await review.innerText(),/生产环境[\s\S]*before-edit[\s\S]*after-edit/);
  assert.doesNotMatch(await review.innerText(),/binding_probe_9F15|driver echoed/);
  assert.deepEqual(await page.evaluate(()=>window.boundEdit.submitted),[]);
  await button('提交 1 行').click();
  await page.getByText(/已提交 1 行 · 此处仍是原结果/).waitFor();
  await second.check();
  assert.equal(await button('编辑此行').count(),0);
  const {queries,prepared,submitted,history}=await page.evaluate(()=>window.boundEdit);
  const request={id:'c',text:template,database:'first',params:[
    {name:'tenant',type:'text',value:filter},{name:'start',type:'number',value:'7'},
  ]};
  assert.deepEqual(queries,[request,request]);
  assert.deepEqual(prepared,[['host-snapshot',1]]);
  assert.deepEqual(submitted,[[{source:'host-snapshot',row:1,token:'host-approval',
    changes:[{name:'label',value:'after-edit'}]}]]);
  assert.deepEqual(history.map(x=>[x.statement,x.status]),[[template,'error'],[template,'success']]);
  assert.doesNotMatch(JSON.stringify(history),/binding_probe_9F15|driver echoed|host-snapshot|host-approval/);
  assert.doesNotMatch(await page.locator('body').innerText(),/binding_probe_9F15|driver echoed/);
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
  if (!process.argv.includes('--semantics')) return;
  await page.evaluate(()=>{
    const {tabs,connections}=window.state();
    const db=name=>({name,tables:[{name:'items',type:'table'},{name:'stale',type:'table'}]});
    const meta=(database,name,table='items')=>({database,table,columns:[{name:'id',type:'int'},{name}]});
    window.nexusApi.sql.catalog=async()=>({kind:'names',names:['shop','shopmirror']});
    window.setState({
      connections:[{...connections[0],type:'mysql',database:''}],
      tabs:[{...tabs[0],dbType:'mysql',database:'shop',id:'mysql'}],activeTabId:'mysql',
      sqlTrees:{c:{databases:[db('shop'),db('shopmirror')]}},
      tableStructures:{
        [window.cacheKey('c','shop','items')]:meta('shop','price'),
        [window.cacheKey('c','shopmirror','items')]:meta('shopmirror','archived_price'),
        [window.cacheKey('other','shopmirror','items')]:meta('shopmirror','unrelated'),
        [window.cacheKey('c','shopmirror','stale')]:meta('shop','wrong_database','stale'),
      },
    });
  });
  await page.waitForFunction(()=>document.querySelector('select[aria-label="当前数据库"]')?.value==='shop');
  const join=' FROM shop.items JOIN shopmirror.items ON shop.items.id=shopmirror.items.id';
  await hints('SELECT id|'+join);
  await page.getByRole('button',{name:/本地检查.*多个对象/}).waitFor({timeout:4000});
  await details.filter({hasText:/^shopmirror\.items\.id/}).first().click({timeout:4000});
  assert.equal(await editor.textContent(),'SELECT `shopmirror`.`items`.`id`'+join);
  const checkFields=async (statement,expected)=>{
    await hints(statement);
    await labels.filter({hasText:new RegExp('^'+expected+'$')}).first().waitFor({timeout:4000});
    const columns=(await labels.allTextContents()).filter(n=>/^(?:archived_price|price|unrelated|wrong_database)$/.test(n));
    assert.deepEqual(columns,[expected]);
    await page.keyboard.press('Escape');
  };
  await checkFields('SELECT t.| FROM items t','price');
  await checkFields('SELECT * FROM items t WHERE EXISTS (SELECT t.| FROM shopmirror.items t)','archived_price');
  const restrict=database=>page.evaluate(database=>window.setState({
    connections:[{...window.state().connections[0],database}],
  }),database);
  await restrict('shop');
  await replace('SELECT m.price FROM shopmirror.items m');
  await page.waitForTimeout(500);
  assert.equal(await page.getByRole('button',{name:/本地检查/}).count(),0);
  await restrict('');
  await page.getByLabel('当前数据库').selectOption('shopmirror');
  await checkFields('SELECT t.| FROM items t','archived_price');
  await page.evaluate(()=>window.setState({sqlTrees:{},connections:[{...window.state().connections[0],deferCatalog:true}]}));
  await checkFields('SELECT a.| FROM shop.items a','price');
  await replace('SELECT t.bad FROM shopmirror.stale t');
  await page.waitForTimeout(500);
  assert.equal(await page.getByRole('button',{name:/本地检查/}).count(),0);
}
async function verifyTemporaryWrite(page,editor,replace) {
  const button = name=>page.getByRole('button',{name,exact:true});
  const dialog = page.getByRole('dialog',{name:'核对临时写入'});
  const apply = button('申请临时写入'), prepare = button('核对写入');
  await page.setViewportSize({width:720,height:490});
  assert.equal(await apply.count(),0);
  await page.evaluate(()=>{
    document.documentElement.dataset.theme='dark';
    const control=window.control={opens:[],revoked:[],writes:[],ordinary:[],cancelled:[],history:[],listeners:new Set()};
    const read = async (kind,sql)=>{
      control.ordinary.push(kind);
      return {results:[{sql,columns:[{name:'id'}],rows:[{id:1}],rowCount:1,durationMs:1}],
        hasError:false,totalDurationMs:1};
    };
    Object.assign(window.nexusApi.sql,{
      executionOptions:async()=>({cancel:true,bound:true,manual:false}),
      executeQuery:async(_id,sql)=>read('run',sql),
      explainQuery:async(_id,sql)=>read('plan',sql),
      cancelQuery:async id=>control.cancelled.push(id),
      onTemporaryWriteCleared:listener=>{
        control.listeners.add(listener);
        return ()=>control.listeners.delete(listener);
      },
      openTemporaryWrite:async request=>{
        control.opens.push(request);
        if (control.decline) throw Error('cancelled');
        const grant={token:'grant-'+control.opens.length,expires:Date.now()+request.minutes*60000};
        if (control.pauseOpen) await new Promise(resolve=>{control.finishOpen=resolve;});
        return grant;
      },
      revokeTemporaryWrite:async token=>control.revoked.push(token),
      executeTemporaryWrite:async request=>{
        control.writes.push(request);
        if (control.pauseWrite) await new Promise(resolve=>{control.finishWrite=resolve;});
        if (control.fail) throw Error("Error invoking remote method 'sql:executeTemporaryWrite': Error: "+control.fail);
        const statement='-- 临时写入 · 单条事务';
        control.history.unshift({statement});
        return {hasError:false,totalDurationMs:7,results:[{sql:request.sql,columns:[],rows:[],rowCount:0,
          durationMs:7,affectedRows:control.pauseWrite?99:3}]};
      },
    });
    window.nexusApi.workspace.getHistory=async()=>[...control.history];
    const conn={id:'c',name:'isolated',type:'mysql',env:'prod',readOnly:true};
    const tab={id:'write-tab',kind:'sql-query',connectionId:'c',dbType:'mysql',database:'first',initialSql:'SELECT 1',title:'Draft'};
    window.setState({connections:[conn],statuses:{c:{connectionId:'c',status:'connected'}},
      tabs:[tab,{...tab,id:'other',title:'Other'}],activeTabId:tab.id});
  });
  const open=async()=>{await apply.click();await prepare.waitFor();};
  const token=()=>page.evaluate(()=>'grant-'+window.control.opens.length);
  const revoked=t=>page.waitForFunction(id=>window.control.revoked.includes(id),t);
  const writeCount=()=>page.evaluate(()=>window.control.writes.length);
  await page.getByText(/切换标签或数据库即撤销/).waitFor();
  await page.getByLabel('临时写入时长').selectOption('5');
  await open();
  assert.deepEqual(await page.evaluate(()=>window.control.opens[0]),{tab:'write-tab',connectionId:'c',database:'first',minutes:5});
  assert.match(await page.getByRole('timer').innerText(),/^(5:00|4:\d\d)$/);
  await prepare.click();
  await page.getByText(/请选中一条简单的 INSERT/).waitFor();
  await editor.focus();
  await page.keyboard.press('Control+Enter');
  await button('固定结果').click();
  await button('固定 1 (1)').click();
  assert.equal(await prepare.isDisabled(),true);
  await button('取消固定').click();
  await button('运行').click();
  await button('运行全部').click();
  await editor.focus();
  await page.keyboard.press('Control+Shift+Enter');
  await button('执行计划').click();
  await page.waitForFunction(()=>window.control.ordinary.length===5);
  assert.deepEqual(await page.evaluate(()=>window.control.ordinary),['run','run','run','run','plan']);
  await replace('DELETE FROM items WHERE id=1; DELETE FROM items WHERE id=2;');
  await page.keyboard.press('Control+a');
  await prepare.click();
  await page.getByText(/请选中一条简单的 INSERT/).waitFor();
  assert.equal(await writeCount(),0);
  const sql='UPDATE items SET note=:note WHERE id=:id';
  await replace(sql);
  await prepare.click();
  await page.getByLabel('note 值').fill("O'Neil; --");
  await page.getByLabel('id 类型').selectOption('number');
  await page.getByLabel('id 值').fill('42');
  await button('下一步').click();
  await dialog.getByText(sql,{exact:true}).waitFor();
  await dialog.getByText(/O'Neil/).waitFor();
  await dialog.getByText(/生产环境还需系统确认/).waitFor();
  assert.equal(await writeCount(),0);
  await button('提交').click();
  await page.getByText(/临时写入已提交，影响 3 行/).waitFor();
  const request=await page.evaluate(()=>window.control.writes[0]);
  assert.match(request.requestId,/^[a-f0-9-]{36}$/i);
  assert.deepEqual(request,{tab:'write-tab',connectionId:'c',database:'first',token:'grant-1',sql,requestId:request.requestId,
    params:[{name:'note',type:'text',value:"O'Neil; --"},{name:'id',type:'number',value:'42'}]});
  await page.waitForFunction(()=>window.state().history[0]?.statement==='-- 临时写入 · 单条事务');
  assert.doesNotMatch(JSON.stringify(await page.evaluate(()=>window.state().history)),/items|Neil|42/);
  await button('恢复只读').click();
  await revoked('grant-1');
  await page.getByText(/临时写入已提交，影响 3 行/).waitFor();
  await page.getByLabel('临时写入时长').selectOption('1');
  await open();
  assert.equal(await page.evaluate(()=>window.control.opens.at(-1).minutes),1);
  await prepare.click();
  await page.getByLabel('note 值').waitFor();
  await page.keyboard.press('Escape');
  await revoked(await token());
  await replace('INSERT INTO items (id) VALUES (1)');
  await open();
  await prepare.click();
  await dialog.waitFor();
  await page.keyboard.press('Escape');
  await revoked(await token());
  assert.equal(await writeCount(),1);

  await open();
  await page.getByRole('combobox',{name:'当前数据库'}).selectOption('second');
  await revoked(await token());
  await open();
  assert.equal(await page.evaluate(()=>window.control.opens.at(-1).database),'second');
  await page.getByText('Other',{exact:true}).click();
  await revoked(await token());
  await apply.waitFor();
  await open();
  assert.equal(await page.evaluate(()=>window.control.opens.at(-1).tab),'other');
  await button('关闭标签页 Other').click();
  await revoked(await token());
  await open();
  await page.evaluate(()=>window.setState({statuses:{}}));
  await revoked(await token());
  await apply.waitFor({state:'hidden'});
  await page.evaluate(()=>window.setState({statuses:{c:{connectionId:'c',status:'connected'}}}));
  await open();
  await page.evaluate(()=>window.setState({connections:[{...window.state().connections[0],name:'changed'}]}));
  await revoked(await token());
  await page.evaluate(()=>{
    window.control.pauseOpen=true;
    window.setState({tabs:window.state().tabs.map(t=>({...t,dbType:'postgresql'})),
      connections:[{...window.state().connections[0],type:'postgresql'}]});
  });
  await apply.click();
  await page.waitForFunction(()=>!!window.control.finishOpen);
  await page.evaluate(()=>{
    for (const listener of window.control.listeners) listener();
    window.control.pauseOpen=false;
    window.control.finishOpen();
  });
  await revoked(await token());
  assert.equal(await prepare.count(),0);
  await open();
  await prepare.click();
  await dialog.waitFor();
  await page.evaluate(()=>{for (const listener of window.control.listeners) listener();});
  await dialog.waitFor({state:'hidden'});
  await apply.waitFor();
  await page.evaluate(()=>{window.control.decline=true;});
  await apply.click();
  await page.getByText(/未获临时授权/).waitFor();
  await page.evaluate(()=>{window.control.decline=false;});
  for (const message of ['已取消生产环境写入。','数据库已确认提交，但授权或会话已结束。请刷新数据，勿重复提交。',
    '临时写入已提交，历史保存失败。请回读确认，勿重复提交。',
    '仅支持一条简单的 INSERT、UPDATE 或 DELETE。请去掉脚本、注释、跨库引用和特殊转义。']) {
    await page.evaluate(value=>{window.control.fail=value;},message);
    await open();
    await prepare.click();
    await button('提交').click();
    await revoked(await token());
    await page.getByText(message,{exact:true}).waitFor();
  }
  await page.evaluate(()=>{window.control.fail='echo-private-value';});
  await open();
  await prepare.click();
  await button('提交').click();
  await revoked(await token());
  await page.getByText(/无法确认提交结果，请回读数据库，勿重复提交/).waitFor();
  assert.doesNotMatch(await page.locator('body').innerText(),/echo-private-value/);
  await page.evaluate(()=>{window.control.fail=false;window.control.pauseWrite=true;});
  await replace('DELETE FROM items WHERE id=1');
  await open();
  await prepare.click();
  await button('提交').click();
  await page.waitForFunction(()=>!!window.control.finishWrite);
  await button('取消写入并恢复只读').click();
  await revoked(await token());
  assert.equal(await page.evaluate(()=>window.control.cancelled[0]===window.control.writes.at(-1).requestId),true);
  await page.evaluate(()=>window.control.finishWrite());
  await page.waitForFunction(()=>window.state().history.length===2 &&
    window.state().toasts.some(entry=>entry.title.includes('之前的临时写入已确认提交')));
  await apply.waitFor();
  assert.doesNotMatch(await page.locator('body').innerText(),/影响 99 行/);
  await page.clock.install();
  await open();
  await page.clock.fastForward(61000);
  await revoked(await token());
  await page.getByText(/临时授权已到期/).waitFor();
  await page.evaluate(()=>window.setState({sqlTrees:{c:{databases:[{name:'missing',tables:[]}]}}}));
  await apply.waitFor({state:'hidden'});
  await page.evaluate(()=>window.setState({sqlTrees:{c:{databases:[{name:'second',tables:[]}]}}}));
  await apply.waitFor();
  await page.evaluate(()=>window.setState({connections:[{...window.state().connections[0],readOnly:false}]}));
  await apply.waitFor({state:'hidden'});
  assert.equal(await page.evaluate(()=>window.control.listeners.size),0);
}
try {
  if (process.argv.length===2) await verifyEditor(true);
  await verifyEditor(process.argv.includes('--bound-edit'));
} finally { await browser.close(); }

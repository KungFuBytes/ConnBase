// Real object trees, store and transfer dialogs. Only the host IPC is simulated.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { build } from 'vite';
import { chromium } from 'playwright';

const entry=resolve('tests/syntheticObjectTransfer.tsx');
const bundle=await build({
  logLevel:'error',build:{write:false,rollupOptions:{input:entry}},
  plugins:[{
    name:'synthetic-object-transfer',
    resolveId(id){ if(id===entry)return entry; },
    load(id){
      if(id===entry)return `
        import { createRoot } from 'react-dom/client';
        import '../src/renderer/index.css';
        import { ObjectTree } from '../plugins/workbenches/data/src/renderer/components/layout/ObjectTree';
        import { useAppStore } from '../src/renderer/store/useAppStore';

        const state=useAppStore;
        const connections=['sales','archive','locked','pg','mirror'].map(id=>({
          id,name:id,type:id==='pg'||id==='mirror'?'postgresql':'mysql',
          readOnly:id==='locked',env:'dev',updatedAt:'revision-'+id,
        }));
        const tables=(...names)=>({tables:names.map(name=>({name,type:'table'})),views:[{name:'summary',type:'view'}]});
        const catalog=db=>({databases:[db]});
        const trees={
          sales:catalog({name:'shop',...tables('orders','missing')}),
          archive:catalog({name:'backup',...tables('orders','copy')}),
          locked:catalog({name:'readonly',...tables('orders')}),
          pg:catalog({name:'origin',schemas:[{name:'public',...tables('orders')}]}),
          mirror:catalog({name:'warehouse',schemas:[
            {name:'public',...tables('orders')},{name:'stage',...tables('orders','copy')},
          ]}),
        };
        let serial=0;
        const session=connectionId=>({status:'connected',connectionId,connectedAt:String(++serial)});
        state.setState({connections,sqlTrees:structuredClone(trees),
          statuses:Object.fromEntries(connections.map(c=>[c.id,session(c.id)]))});
        window.change=async(kind,id='sales')=>{
          if(kind==='refresh')return state.getState().refreshSchema(id);
          if(kind==='revision')return state.setState(s=>({connections:s.connections.map(c=>
            c.id===id?{...c,updatedAt:'revision-'+(++serial)}:c)}));
          if(kind!=='reconnect')throw Error('Unknown test mutation');
          state.setState(s=>({statuses:{...s.statuses,[id]:{connectionId:id,status:'disconnected'}}}));
          await new Promise(resolve=>requestAnimationFrame(resolve));
          state.setState(s=>({statuses:{...s.statuses,[id]:session(id)}}));
        };
        const log=window.log={reads:[],rows:0,transfers:[],clipboard:[],unexpected:[]};
        const clipboard={};
        for(const key of ['writeText','readText','read','write']){
          clipboard[key]=async()=>{log.clipboard.push(key);return '';};
        }
        Object.defineProperty(navigator,'clipboard',{value:clipboard});
        document.execCommand=command=>{log.clipboard.push(command);return false;};
        for(const key of ['copy','cut','paste'])document.addEventListener(key,event=>{
          event.preventDefault();log.clipboard.push(key);
        });
        const handlers=new Set();
        window.listeners=()=>handlers.size;
        window.tabs=()=>state.getState().tabs;
        const unexpected=method=>async()=>{log.unexpected.push(method);throw Error(method);};
        window.nexusApi={
          sql:{
            objectPins:async()=>[],
            getSchemaTree:async id=>structuredClone(trees[id]),
            getTableData:async()=>{log.rows++;throw Error('Unexpected row read');},
            executeQuery:unexpected('executeQuery'),schemaDeployment:unexpected('schemaDeployment'),
            getTableStructure:async(id,database,table,schema)=>{
              log.reads.push({id,database,table,schema});
              if(window.hold===id){
                window.hold='';
                await new Promise(resolve=>window.resume=resolve);
                window.resume=undefined;
              }
              const columns=['id','title'].map((name,i)=>({name,type:i?'text':'int',
                nullable:!!i,primaryKey:!i,autoIncrement:false,defaultValue:null}));
              return {database,table,schema,columns,indexes:[],foreignKeys:[],ddl:''};
            },
          },
          io:{
            onProgress:fn=>{handlers.add(fn);return ()=>handlers.delete(fn);},
            cancelJob:async()=>{},
            transferBatch:unexpected('transferBatch'),
            transferData:async req=>{
              log.transfers.push(structuredClone(req));
              if(req.action==='apply')return {success:true,rowCount:1,reportToken:'finished'};
              return {success:true,preview:{
                mode:req.mode,token:'approval-'+log.transfers.length,total:1,selfReference:false,verifiedReferences:0,
                counts:{insert:1,skip:0,unchanged:0,update:0},sample:[{id:7,title:'示例'}],
                decisions:[{action:'insert',before:null}],
              }};
            },
          },
        };
        function Demo(){
          const items=useAppStore(s=>s.connections);
          return <main style={{height:'100vh',overflow:'auto',display:'grid',
            alignContent:'start',gridTemplateColumns:'repeat(auto-fit,minmax(264px,1fr))'}}>
            {items.map(connection=><section key={connection.id} aria-label={connection.id} style={{minWidth:0}}>
              <ObjectTree connection={connection} filter=""/>
            </section>)}
          </main>;
        }
        createRoot(document.getElementById('root')).render(<Demo/>);
      `;
    },
  }],
});

const browser=await chromium.launch();
try {
  const page=await browser.newPage({offline:true,viewport:{width:1160,height:720}});
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.setDefaultTimeout(7000);
  await page.route('http://localhost/',r=>r.fulfill({contentType:'text/html',
    body:'<!doctype html><html lang="zh-CN"><body><div id="root"></div></body></html>'}));
  await page.goto('http://localhost/');
  for(const file of bundle.output){
    if(file.fileName.endsWith('.css'))await page.addStyleTag({content:file.source});
    if(file.type==='chunk' && file.isEntry)await page.addScriptTag({content:file.code,type:'module'});
  }
  const button=(scope,name)=>scope.getByRole('button',{name,exact:true});
  const node=(id,name)=>button(page.getByRole('region',{name:id,exact:true}),name);
  const menu=page.getByRole('menu');
  const option=name=>menu.getByRole('menuitem',{name,exact:true});
  const dialog=name=>page.getByRole('dialog',{name,exact:true});
  const transfer=dialog('跨库传输'),diff=dialog('对比表结构'),preparing=dialog('准备粘贴表');
  const field=name=>transfer.getByLabel(name,{exact:true});
  const preview=button(transfer,'预览传输'),apply=button(transfer,'确认追加 1 行');
  const source=node('sales','打开 shop.orders'),destination=node('archive','数据库 backup');
  const other=node('archive','打开 backup.copy');
  const pg=node('pg','打开 origin.public.orders');
  const stage=node('mirror','Schema warehouse.stage');
  const rendered=()=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
  const log=()=>page.evaluate(()=>window.log);
  const transfers=async()=>(await log()).transfers;
  const writes=async()=>(await transfers()).filter(r=>r.action==='apply');
  const close=async()=>{
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({state:'hidden'});
  };
  const choose=async(target,name)=>{
    await target.click({button:'right'});
    await option(name).click();
    await menu.waitFor({state:'hidden'});
  };
  const copy=(target=source)=>choose(target,'复制表');
  const paste=(target=destination)=>choose(target,'粘贴表');
  const key=async(target,shortcut)=>{
    await target.focus();
    await target.press(shortcut);
  };
  const fits=async locator=>assert.ok(await locator.evaluate(n=>{
    const r=n.getBoundingClientRect();
    return r.left>=-1 && r.right<=innerWidth+1 && r.top>=-1 && r.bottom<=innerHeight+1 &&
      n.scrollWidth<=n.clientWidth+1;
  }),'Popup must fit the viewport');
  const checkTarget=async(connection,database,schema,table)=>{
    await transfer.waitFor();
    const values=await Promise.all(['目标连接','目标库','目标 Schema','目标表','写入策略'].map(label=>field(label).inputValue()));
    assert.deepEqual(values,[connection,database,schema,table,'append']);
    await transfer.getByText('范围 · 整表',{exact:true}).waitFor();
    assert.equal(await field('数据范围').count(),0);
  };
  const approve=async(from,to)=>{
    await preview.click();
    const check=field('确认向目标表追加');
    await check.waitFor();
    const request=(await transfers()).at(-1);
    assert.equal(request.action,'preview');
    assert.equal(request.mode,'append');
    assert.equal(request.filter,undefined);
    const address=t=>[t.connectionId,t.database,t.schema,t.table];
    assert.deepEqual(address(request.source),from);
    assert.deepEqual(address(request.target),to);
    assert.deepEqual(request.mapping,['id','title'].map(name=>({source:name,target:name})));
    assert.ok(await apply.isDisabled());
    await check.check();
    assert.ok(await apply.isEnabled());
  };

  const blocked=async(target,name)=>{
    await target.click({button:'right'});
    await rendered();
    const command=option(name);
    assert.ok(!await command.isVisible() || await command.isDisabled(),'Unexpected enabled '+name);
    if(await menu.isVisible())await page.keyboard.press('Escape');
    await menu.waitFor({state:'hidden'});
    assert.equal(await page.getByRole('dialog').count(),0);
  };
  const original=['sales','shop',undefined,'orders'];
  const backup=['archive','backup',undefined,'orders'];
  const change=async(kind,id='sales')=>{
    await page.evaluate(([k,i])=>window.change(k,i),[kind,id]);
    await rendered();
  };
  await blocked(node('sales','打开 shop.summary'),'复制表');
  await copy();
  assert.deepEqual(await transfers(),[]);
  assert.equal((await log()).rows,0);
  assert.deepEqual((await log()).clipboard,[]);
  await blocked(node('sales','数据库 shop'),'粘贴表');
  await blocked(node('locked','数据库 readonly'),'粘贴表');
  await blocked(node('archive','打开 backup.summary'),'粘贴表');
  await paste();
  await checkTarget('archive','backup','','orders');
  assert.equal(await field('目标表').locator('option[value="summary"]').count(),0);
  assert.equal((await transfers()).length,0);
  await approve(original,backup);
  assert.deepEqual(await writes(),[]);
  await apply.click();
  await page.waitForFunction(()=>window.log.transfers.some(r=>r.action==='apply'));
  const [{requestId,...confirmed}]=await writes();
  assert.ok(requestId);
  assert.deepEqual(confirmed,{action:'apply',token:'approval-1',confirmTable:'orders'});
  await rendered();
  if(await transfer.isVisible())await close();

  // No transfer ticket can survive a new source catalog, session or config,
  // even when the connection ID and the visible table names stay the same.
  for(const kind of ['refresh','reconnect','revision']){
    await copy();
    await paste(other);
    await checkTarget('archive','backup','','copy');
    await approve(original,['archive','backup',undefined,'copy']);
    const before=await transfers();
    await change(kind);
    assert.ok(!await apply.isVisible() || await apply.isDisabled(),'Stale approval after '+kind);
    if(await page.getByRole('dialog').isVisible())await close();
    await blocked(destination,'粘贴表');
    await key(destination,'Control+v');
    await rendered();
    assert.ok(!await transfer.isVisible());
    assert.deepEqual(await transfers(),before);
  }

  // An in-flight late source read cannot revive a dismissed wizard.
  await copy();
  await page.evaluate(()=>window.hold='sales');
  const beforeCancel=await transfers();
  await paste();
  await page.waitForFunction(()=>typeof window.resume==='function');
  await button(preparing,'取消').click();
  await preparing.waitFor({state:'hidden'});
  await page.evaluate(()=>window.resume());
  await rendered();
  assert.equal(await page.getByRole('dialog').count(),0);
  assert.deepEqual(await transfers(),beforeCancel);

  // Creating a missing table is explicitly routed to the structure review.
  await copy(node('sales','打开 shop.missing'));
  await paste();
  await checkTarget('archive','backup','','');
  assert.ok(await preview.isDisabled());
  await button(transfer,'按来源创建缺表').click();
  await diff.waitFor();
  for(const [name,value] of Object.entries({
    '参考连接 *':'sales','参考数据库 *':'shop','参考表 *':'missing',
    '目标连接 *':'archive','目标数据库 *':'backup','目标操作':'create','新建目标表名 *':'missing',
  }))assert.equal(await diff.getByLabel(name,{exact:true}).inputValue(),value,name);
  assert.deepEqual(await transfers(),beforeCancel);
  await close();

  // PostgreSQL has two identically named target tables. Never guess public.
  const pgSource=['pg','origin','public','orders'];
  const pgTarget=['mirror','warehouse','stage','orders'];
  await copy(pg);
  const pgStart=(await log()).reads.length;
  await paste(node('mirror','数据库 warehouse'));
  await checkTarget('mirror','warehouse','','');
  assert.ok(await preview.isDisabled());
  assert.ok(!(await log()).reads.slice(pgStart).some(r=>r.id==='mirror'));
  await field('目标 Schema').selectOption('stage');
  if(!await field('目标表').inputValue())await field('目标表').selectOption('orders');
  await checkTarget('mirror','warehouse','stage','orders');
  await approve(pgSource,pgTarget);
  await change('reconnect','mirror');
  assert.ok(!await apply.isVisible() || await apply.isDisabled());
  if(await page.getByRole('dialog').isVisible())await close();

  // Keyboard-only commands on a narrow screen must use the focused node.
  await page.setViewportSize({width:390,height:595});
  await page.evaluate(()=>document.documentElement.dataset.cbTheme='dark');
  await key(pg,'Shift+F10');
  await option('复制表').waitFor();
  await fits(menu);
  const enabled=menu.locator('button:enabled');
  assert.ok(await enabled.count()>=2);
  await page.keyboard.press('End');
  assert.ok(await enabled.last().evaluate(el=>el===document.activeElement));
  await page.keyboard.press('ArrowDown');
  assert.ok(await enabled.first().evaluate(el=>el===document.activeElement));
  await page.keyboard.press('Escape');
  await menu.waitFor({state:'hidden'});
  assert.ok(await pg.evaluate(el=>el===document.activeElement));
  await key(pg,'Control+c');
  await key(stage,'Control+v');
  await checkTarget('mirror','warehouse','stage','orders');
  await fits(transfer);
  assert.ok(await transfer.evaluate(d=>d.querySelector('.cbui-dialog-body').scrollWidth<=
    d.querySelector('.cbui-dialog-body').clientWidth+1));
  await approve(pgSource,pgTarget);
  await close();
  await copy(pg);
  await paste(stage);
  await checkTarget('mirror','warehouse','stage','orders');
  await close();

  await rendered();
  assert.equal((await writes()).length,1);
  const final=await log();
  assert.equal(final.rows,0);
  assert.deepEqual(final.unexpected,[]);
  assert.deepEqual(final.clipboard,[]);
  assert.deepEqual(await page.evaluate(()=>window.tabs()),[]);
  assert.equal(await page.evaluate(()=>window.listeners()),0);
  assert.deepEqual(errors,[]);
  console.log('PASS — object tree copy/paste, table mapping, guarded preview, missing tables, schema scope, keyboard and cancellation');
} finally {await browser.close();}

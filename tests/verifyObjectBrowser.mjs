// Exercise the production tree and browser against a private, in-memory catalog.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { build } from 'vite';
import { chromium } from 'playwright';

const entry = resolve('tests/syntheticObjects.tsx');
const bundle = await build({
  logLevel:'error', build:{write:false,rollupOptions:{input:entry}},
  plugins:[{
    name:'synthetic-objects',
    resolveId(id) { if (id===entry) return entry; },
    load(id) {
      if (id===entry) return `
        import { createRoot } from 'react-dom/client';
        import { useState } from 'react';
        import '../src/renderer/index.css';
        import { ObjectTree } from '../plugins/workbenches/data/src/renderer/components/layout/ObjectTree';
        import { useAppStore } from '../src/renderer/store/useAppStore';
        const connections = ['one','two'].map(id=>({id,name:id,type:'postgresql',env:'dev',updatedAt:'cfg-'+id}));
        const table = name => ({name,type:'table'});
        const tree = {databases:[{name:'db',schemas:[
          {name:'public',tables:[table('items'),table('parent'),...Array.from({length:120},(_,i)=>table('t'+i))],
            views:[{name:'listed',type:'view'}]},
          {name:'archive',tables:[table('items')],views:[{name:'listed',type:'view'}]},
        ]}]};
        let serial=0;
        const status = id => ({connectionId:id,status:'connected',connectedAt:String(++serial)});
        useAppStore.setState({
          connections,sqlTrees:{one:tree,two:tree},statuses:{one:status('one'),two:status('two')},
        });
        window.tabs = ()=>useAppStore.getState().tabs;
        Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copied=text}}});
        window.calls = [];
        window.waiting = [];
        let denied = true;
        window.savedPins = [];
        window.replaceTree = () => useAppStore.setState(s=>({sqlTrees:{...s.sqlTrees,one:{databases:[]}}}));
        window.nexusApi = {sql:{
          catalog: async ({action,database,schema,type,name,requestId})=>{
            if(action==='cancel'){window.stopped=requestId;return {kind:'canceled'}}
            if(window.waitForLinks)await new Promise(resolve=>window.resumeLinks=resolve);
            if(name==='parent')return {kind:'error',message:'无权查看定义'};
            return {kind:'references',partial:true,object:{database,schema,type,name},incoming:[],outgoing:[]};
          },
          objectPins: async ({connectionId,connectionRevision,connectedAt,action}) => {
            const state=useAppStore.getState();
            if (connectionRevision!=='cfg-'+connectionId || state.statuses[connectionId].connectedAt!==connectedAt) throw Error();
            if (connectionId!=='one') return [];
            if (action.kind==='save') window.savedPins.push({id:'p1',object:action.object});
            if (action.kind==='remove') window.savedPins=window.savedPins.filter(p=>p.id!==action.id);
            if (action.kind==='open' && window.refuseOpen) throw Error();
            return structuredClone(window.savedPins);
          },
          getTableStructure: async (id,database,table,schema) => {
            window.calls.push({id,database,table,schema});
            if (window.hold) await new Promise(resolve=>window.waiting.push(resolve));
            if (denied && table==='t20') { denied=false; throw Error('restricted'); }
            const f = (referencedTable,referencedSchema) => ({
              name:'fk_'+table,column:'id',referencedTable,referencedSchema,referencedColumn:'id',
            });
            return {database,table,schema,columns:[{name:'id',type:'int',nullable:false,primaryKey:true}], indexes:[],
              foreignKeys: table==='items' ? [f('parent','public')] :
                table==='t0' ? [f('items','public')] :
                table==='t2' ? [f('items','archive')] :
                table==='t5' ? [f('items',undefined)] : [],
              ddl:'CREATE TABLE '+table+' (id INT)'};
          }
        }};
        function Demo() {
          const [show,display] = useState(true);
          const [index,switchTo] = useState(0);
          const [query,search] = useState('');
          return <><button onClick={()=>display(v=>!v)}>折叠切换</button>
            <button onClick={()=>switchTo(v=>1-v)}>切换连接</button>
            <button onClick={()=>useAppStore.setState(s=>({statuses:{...s.statuses,one:status('one')}}))}>新会话</button>
            <input aria-label="侧栏搜索" value={query} onChange={e=>search(e.target.value)}/>
            <div style={{width:244}}>{show && <ObjectTree key={connections[index].id} connection={connections[index]} filter={query}/>}</div></>;
        }
        createRoot(document.getElementById('root')).render(<Demo/>);
      `;
    }
  }],
});

const browser = await chromium.launch();
try {
  const page = await browser.newPage({offline:true});
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on('pageerror',e=>errors.push(e.message));
  // The desktop uses crypto.randomUUID for cancelable catalog jobs.
  await page.route('http://localhost/',route=>route.fulfill({contentType:'text/html',body:'<div id="root"></div>'}));
  await page.goto('http://localhost/');
  for (const item of bundle.output) {
    if (item.fileName.endsWith('.css')) await page.addStyleTag({content:item.source});
    if (item.type==='chunk' && item.isEntry) await page.addScriptTag({content:item.code,type:'module'});
  }
  const button = name => page.getByRole('button',{name,exact:true});
  const dialog = page.getByRole('dialog');
  const action = name => dialog.getByRole('button',{name,exact:true});
  const callCount = ()=>page.evaluate(()=>window.calls.length);
  const search = page.getByLabel('侧栏搜索');
  await button('再显示 23 个（共 123 个）').click();
  await page.getByText('t119',{exact:true}).waitFor();
  await search.fill('archive.items');
  await button('打开 db.archive.items').waitFor();
  assert.equal(await button('打开 db.public.items').count(),0);
  await search.fill('');
  await button('浏览对象 · 125').click();
  await dialog.getByRole('table',{name:'匹配对象'}).waitFor();
  assert.equal(await page.evaluate(()=>document.activeElement.placeholder),'名称或完整路径');
  await action('批量管理').click();
  await action('选择本页').click();
  await dialog.getByText('已选 25 / 100 · 本页外 0').waitFor();
  assert.ok(await action('打开所选').isDisabled());
  await action('取消本页').click();
  const choose=name=>dialog.getByLabel('选择对象 db.public.'+name,{exact:true});
  await choose('items').check();
  await choose('parent').check();
  await action('复制完整名称').click();
  await dialog.getByText('已复制 2 个完整名称。').waitFor();
  assert.equal(await page.evaluate(()=>window.copied),'db.public.items\ndb.public.parent');
  await page.evaluate(()=>window.waitForLinks=true);
  await action('核对所选视图依赖').click();
  await page.waitForFunction(()=>!!window.resumeLinks);
  await action('停止核对依赖').click();
  await page.waitForFunction(()=>!!window.stopped);
  await page.evaluate(()=>{window.waitForLinks=false;window.resumeLinks()});
  await dialog.getByText('已停止 0 / 2').waitFor();
  await action('核对所选视图依赖').click();
  await dialog.getByText('已核对 2 / 2 · 失败 1').waitFor();
  await dialog.locator('summary').filter({hasText:'db.public.parent'}).click();
  await dialog.getByText('无权查看定义').waitFor();
  await dialog.locator('summary').filter({hasText:'db.public.items'}).click();
  await dialog.getByText(/部分定义不可见/).waitFor();
  await action('退出批量管理').click();
  await action('下一页').click();
  await dialog.getByText('26–50 / 125 个对象').waitFor();
  await dialog.getByLabel('数据库',{exact:true}).selectOption('db');
  await dialog.getByLabel('Schema',{exact:true}).selectOption('archive');
  await dialog.getByLabel('对象类型').selectOption('view');
  await dialog.getByLabel('对象名称').fill('LIST');
  await action('固定 db.archive.listed').click();
  await action('保存到本机 db.archive.listed').click();
  await action('移除本机固定 db.archive.listed').waitFor();
  assert.deepEqual(await page.evaluate(()=>window.savedPins[0].object),{
    database:'db',schema:'archive',name:'listed',type:'view',
  });
  assert.equal(await callCount(),0);
  await action('db.archive.listed').click();
  await dialog.getByText(/视图依赖未知/).waitFor();
  await dialog.getByText(/DDL 未知/).waitFor();
  await action('返回对象列表').click();
  await page.keyboard.press('Escape');
  await button('打开固定项 db.archive.listed').waitFor();
  await page.getByText('items',{exact:true}).hover();
  await button('固定 db.public.items').click();
  await button('折叠切换').click();
  await button('折叠切换').click();
  await button('2 已固定').waitFor();
  await button('切换连接').click();
  assert.equal(await button('2 已固定').count(),0);
  assert.equal(await button('本机固定 · 1').count(),0);
  await button('切换连接').click();
  await button('2 已固定').click();
  await dialog.getByText('1–2 / 2 个对象').waitFor();
  await action('db.public.items').click();
  await dialog.getByText('查看 DDL',{exact:true}).click();
  assert.match(await dialog.locator('pre').innerText(),/CREATE TABLE items/);
  assert.equal(await callCount(),2);
  await action('核对下 25 张表').click();
  await dialog.getByText(/成功 25 · 未读 97 · 失败 1/).waitFor();
  assert.equal(await callCount(),27);
  await dialog.getByText(/1 处目标或列无法确认/).waitFor();
  await action('db.public.t0').waitFor();
  assert.equal(await action('db.public.t2').count(),0);
  await action('重试失败项（1）').click();
  await dialog.getByText(/成功 26 · 未读 97 · 失败 0/).waitFor();
  await page.evaluate(()=>window.hold=true);
  await action('核对下 25 张表').click();
  await page.waitForFunction(()=>window.waiting.length===3);
  await action('停止核对').click();
  await page.evaluate(()=>{window.hold=false;window.waiting.forEach(done=>done());});
  await dialog.getByText('已停止，保留已返回的结果。').waitFor();
  assert.equal(await callCount(),31);
  await page.setViewportSize({width:380,height:660});
  await page.evaluate(()=>document.documentElement.dataset.cbTheme='dark');
  assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1 && el.getBoundingClientRect().right<=innerWidth));
  await action('db.public.parent').click();
  await dialog.getByText('db.public.parent',{exact:true}).waitFor();
  await action('返回上个对象').click();
  await dialog.getByText('查看 DDL').waitFor();
  await action('打开表').click();
  const tab = await page.evaluate(()=>window.tabs().at(-1));
  assert.deepEqual([tab.connectionId,tab.database,tab.schema,tab.table],['one','db','public','items']);
  await button('2 已固定').click();
  await action('取消固定 db.public.items').click();
  await dialog.getByText('1–1 / 1 个对象').waitFor();
  await page.keyboard.press('Escape');
  await button('新会话').click();
  assert.equal(await button('1 已固定').count(),0);
  await button('本机固定 · 1').click();
  const openSaved=action('打开本机固定项 db / archive / listed · 视图');
  assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await page.evaluate(()=>window.refuseOpen=true);
  await openSaved.click();
  await dialog.getByText(/操作未完成/).waitFor();
  assert.equal(await page.evaluate(()=>window.tabs().length),1);
  await page.evaluate(()=>window.refuseOpen=false);
  await openSaved.click();
  await dialog.waitFor({state:'hidden'});
  const view=await page.evaluate(()=>window.tabs().at(-1));
  assert.deepEqual([view.connectionId,view.database,view.schema,view.table],['one','db','archive','listed']);
  await button('浏览对象 · 125').click();
  await action('批量管理').click();
  await choose('t3').focus();
  await page.keyboard.press('Space');
  await choose('t4').check();
  await dialog.getByText('已选 2 / 100 · 本页外 0').waitFor();
  assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await action('打开所选').click();
  await dialog.waitFor({state:'hidden'});
  assert.deepEqual(await page.evaluate(()=>window.tabs().slice(-2).map(t=>t.table)),['t3','t4']);
  await page.evaluate(()=>window.replaceTree());
  await button('本机固定 · 1').click();
  await dialog.getByText(/对象缺失/).waitFor();
  assert.ok(await openSaved.isDisabled());
  await action('移除本机固定 db / archive / listed · 视图').click();
  await page.getByText('暂无可见数据库').waitFor();
  assert.deepEqual(await page.evaluate(()=>window.savedPins),[]);
  assert.deepEqual(errors,[]);
  console.log('PASS — 125 objects, session and local pins, reconnect, target checks, removal, narrow layout, DDL and dependency navigation');
} finally { await browser.close(); }

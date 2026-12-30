// Run the actual tree, browser and cache against a simulated, offline catalog.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { build } from 'vite';
import { chromium } from 'playwright';

const entry = resolve('tests/syntheticOnlineSearch.tsx');
const bundle = await build({
  logLevel: 'error', build: { write: false, rollupOptions: { input: entry } },
  plugins: [{
    name: 'synthetic-online-search',
    resolveId(id) { if (id === entry) return entry; },
    load(id) {
      if (id === entry) return `
        import { createRoot } from 'react-dom/client';
        import '../src/renderer/index.css';
        import { ObjectTree } from '../plugins/workbenches/data/src/renderer/components/layout/ObjectTree';
        import { useAppStore } from '../src/renderer/store/useAppStore';
        const root = createRoot(document.getElementById('root'));
        const state = () => useAppStore.getState();
        let serial = 0;
        const session = () => ({ connectionId:'c', status:'connected', connectedAt:String(++serial) });
        const test = window.test = { requests:[], structures:[], loads:0 };
        test.tabs = () => state().tabs;
        test.cache = () => Object.values(state().tableStructures).map(s=>s.table);
        test.reconnect = () => useAppStore.setState({statuses:{c:session()}});
        test.mount = (type,empty=false) => {
          const connection = {id:'c',name:'QA',type,env:'dev',updatedAt:'v1',deferCatalog:true};
          useAppStore.setState({
            connections:[connection],statuses:{c:session()},sqlTrees:empty?{c:{databases:[]}}:{},tableStructures:{},
          });
          root.render(<div style={{width:230}}><ObjectTree key={serial} connection={connection} filter=""/></div>);
        };
        window.nexusApi = {sql:{
          objectPins: async()=>[],
          getSchemaTree:async()=>{
            test.loads++;
            return {databases:[{name:'test.sqlite',tables:[{name:'items',type:'table'}],views:[]}]};
          },
          getTableStructure:async(id,database,table,schema)=>{
            test.structures.push({id,database,table,schema});
            const columns=[{name:'a%_one',type:'TEXT',nullable:true},{name:'b%_two',type:'TEXT',nullable:true}];
            return {database,table,schema,columns,indexes:[],foreignKeys:[],ddl:'CREATE TABLE '+table+' (a TEXT)'};
          },
          catalog:async req=>{
            test.requests.push(structuredClone(req));
            const {type}=state().connections[0];
            const {action,database}=req;
            const pg=type==='postgresql';
            const mode=test.mode;
            if (action==='cancel') return {kind:'canceled'};
            if (mode==='slow-'+action) await new Promise(resolve=>{test.finish=resolve;});
            if (mode==='deny-'+action) return {kind:'error',message:'无法读取在线目录，请核对当前账号权限。'};
            if (action==='databases') return {kind:'names',names:pg?['first','other']:[type==='sqlite'?'test.sqlite':'mydb']};
            if (action==='schemas') return {kind:'names',names:database==='first'?['public','archive']:['secondary']};
            const item={database,...(pg?{schema:req.schema||'archive'}:{}),type:req.type==='view'?'view':'table',name:'items'};
            if (action==='resolve') return {kind:'objects',hasMore:false,
              items:mode==='duplicate'?[item,item]:[{...item,name:req.name,...(mode==='wrong'?{database:'wrong'}:{})}]};
            if (action!=='search') throw Error('Unexpected command');
            if (req.query==='absent') return {kind:'objects',hasMore:false,items:[]};
            if (req.field==='column') return {kind:'objects',hasMore:false,
              items:['a%_one','b%_two'].map(column=>({...item,column}))};
            const objects=[item,...Array.from({length:25},(_,i)=>({...item,name:'test_'+i+'长'.repeat(80)}))];
            return {kind:'objects',items:objects.slice(req.offset,req.offset+req.limit),hasMore:req.offset+req.limit<objects.length};
          },
        }};
        test.mount('postgresql');
      `;
    },
  }],
});
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ offline:true });
  page.setDefaultTimeout(9000);
  const errors = [];
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('http://localhost/',r=>r.fulfill({contentType:'text/html',body:'<!doctype html><div id="root"></div>'}));
  await page.goto('http://localhost/');
  for (const item of bundle.output) {
    if (item.fileName.endsWith('.css')) await page.addStyleTag({content:item.source});
    if (item.type==='chunk' && item.isEntry) await page.addScriptTag({content:item.code,type:'module'});
  }
  const button = name => page.getByRole('button',{name,exact:true});
  const dialog = page.getByRole('dialog',{name:'对象浏览器 · QA'});
  const field = name => dialog.getByLabel(name,{exact:true});
  const click = name => dialog.getByRole('button',{name,exact:true}).click();
  const action = name => dialog.getByRole('button',{name,exact:true});
  const mode = value => page.evaluate(v=>{test.mode=v;},value);
  const requests = action => page.evaluate(a=>test.requests.filter(r=>r.action===a),action);
  const tabs = () => page.evaluate(()=>test.tabs());
  const open = async () => {await button('在线查找').click();await dialog.waitFor();};
  const finish = () => page.evaluate(()=>test.finish());
  const db = field('数据库 *');
  const schema = field('Schema');
  const query = field('查找内容');
  const output = dialog.getByRole('table',{name:'在线查找结果'});
  const rows = output.locator('tbody tr');
  const fits = () => dialog.evaluate(d=>[d,d.querySelector('.cbui-dialog-body'),...d.querySelectorAll('.cb-online-results')]
    .every(el=>el.scrollWidth<=el.clientWidth+1));
  await page.getByText('未加载完整目录',{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>test.requests.length),0);
  await mode('deny-databases');
  await open();
  await dialog.getByText(/核对当前账号权限/).waitFor();
  assert.equal(await output.count(),0);
  await mode('');
  await click('重试');
  await db.selectOption('first');
  await schema.selectOption('public');
  await mode('slow-schemas');
  await db.selectOption('other');
  await action('取消查找').waitFor();
  await mode('');
  await db.selectOption('first');
  await schema.selectOption('archive');
  await finish();
  assert.doesNotMatch(await schema.innerText(),/secondary/);
  assert.equal((await requests('search')).length,0);
  await click('查找');
  await dialog.getByText('1–25 条',{exact:true}).waitFor();
  assert.equal(await rows.count(),25);
  await page.setViewportSize({width:375,height:610});
  await page.evaluate(()=>{document.documentElement.dataset.cbTheme='dark';});
  assert.ok(await fits());
  await click('下一页');
  await dialog.getByText('26–26 条',{exact:true}).waitFor();
  assert.ok(await action('下一页').isDisabled());
  await click('上一页');
  await dialog.getByText('1–25 条',{exact:true}).waitFor();
  assert.deepEqual((await requests('search')).map(r=>[r.offset,r.limit,r.query]),[[0,25,''],[25,25,''],[0,25,'']]);
  await field('查找范围').selectOption('column');
  await query.fill('  ');
  assert.ok(await action('查找').isDisabled());
  await query.fill('x'.repeat(129));
  await dialog.getByText('查找内容最多 128 个字符。',{exact:true}).waitFor();
  assert.ok(await action('查找').isDisabled());
  await field('对象类型').selectOption('table');
  await query.fill('%_');
  await mode('deny-search');
  await query.press('Enter');
  await dialog.getByText(/核对当前账号权限/).waitFor();
  assert.equal(await output.count(),0);
  await mode('');
  await click('重试');
  await output.waitFor();
  const {requestId,...sent}=(await requests('search')).at(-1);
  assert.match(requestId,/^[a-f0-9-]{36}$/);
  assert.deepEqual(sent,{connectionId:'c',action:'search',database:'first',schema:'archive',field:'column',
    type:'table',query:'%_',offset:0,limit:25});
  assert.equal(await rows.count(),2);
  assert.deepEqual(await rows.locator('td:nth-child(3)').allInnerTexts(),['a%_one','b%_two']);
  assert.ok(await fits());
  assert.deepEqual(await page.evaluate(()=>[test.loads,test.structures.length]),[0,0]);

  await mode('duplicate');
  await action('打开').first().click();
  await dialog.getByText(/无法唯一确认/).waitFor();
  assert.deepEqual(await tabs(),[]);
  await mode('');
  await action('详情').last().click();
  await dialog.getByText(/列 2 · 索引 0/).waitFor();
  await dialog.getByText(/加载完整目录后可核对/).waitFor();
  assert.equal(await action('保存到本机').count(),0);
  assert.deepEqual(await page.evaluate(()=>test.structures),[{id:'c',database:'first',schema:'archive',table:'items'}]);
  assert.deepEqual(await page.evaluate(()=>test.cache()),['items']);
  await mode('wrong');
  await click('打开表');
  await dialog.getByText(/无法唯一确认/).waitFor();
  assert.deepEqual(await tabs(),[]);
  await mode('');
  await click('返回查找结果');
  await output.waitFor();
  assert.equal(await query.inputValue(),'%_');
  await action('打开').last().click();
  await dialog.waitFor({state:'hidden'});
  const [tab]=await tabs();
  assert.deepEqual([tab.connectionId,tab.database,tab.schema,tab.table],['c','first','archive','items']);
  const resolved=await requests('resolve');
  assert.equal(resolved.length,4);
  assert.ok(resolved.every(r=>r.type==='table' && r.name==='items' && r.schema==='archive' && !('column' in r)));
  await open();
  await db.selectOption('first');
  await schema.selectOption('archive');
  await query.press('Enter');
  await action('详情').first().click();
  await dialog.getByText(/列 2 · 索引 0/).waitFor();
  await click('打开表');
  await dialog.waitFor({state:'hidden'});
  assert.equal((await tabs()).length,2);
  assert.equal(await page.evaluate(()=>test.structures.length),2);

  await open();
  await db.selectOption('first');
  await schema.selectOption('public');
  await mode('slow-search');
  await click('查找');
  await click('取消查找');
  await dialog.getByText('已取消查找。').waitFor();
  assert.equal((await requests('cancel')).at(-1).requestId,(await requests('search')).at(-1).requestId);
  await mode('');
  await query.fill('absent');
  await query.press('Enter');
  await dialog.getByText(/当前账号可见范围内没有匹配结果/).waitFor();
  await finish();
  assert.equal(await output.count(),0);
  await query.fill('');
  await click('查找');
  await mode('slow-resolve');
  await action('打开').first().click();
  await action('取消查找').waitFor();
  await schema.selectOption('archive');
  await finish();
  assert.equal(await output.count(),0);
  assert.equal((await tabs()).length,2);
  await click('查找');
  await action('打开').first().click();
  await action('取消查找').waitFor();
  await page.evaluate(()=>test.reconnect());
  await dialog.waitFor({state:'hidden'});
  await finish();
  assert.equal((await tabs()).length,2);

  await mode('');
  await page.evaluate(()=>test.mount('mysql',true));
  await page.getByText('暂无可见数据库',{exact:true}).waitFor();
  await open();
  await field('对象类型').selectOption('view');
  await click('查找');
  await output.waitFor();
  assert.equal(await schema.count(),0);
  assert.equal((await requests('search')).at(-1).type,'view');
  await action('打开').first().click();
  await dialog.waitFor({state:'hidden'});
  assert.equal((await requests('resolve')).at(-1).type,'view');
  assert.equal((await tabs()).at(-1).database,'mydb');
  await page.evaluate(()=>test.mount('sqlite'));
  await open();
  await click('查找');
  await output.waitFor();
  assert.equal(await db.inputValue(),'test.sqlite');
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
  assert.equal(await page.evaluate(()=>test.loads),0);
  await button('加载完整目录').click();
  await button('浏览对象 · 1').waitFor();
  assert.equal(await page.evaluate(()=>test.loads),1);
  await button('浏览对象 · 1').click();
  await dialog.getByRole('table',{name:'匹配对象'}).waitFor();
  await click('在线查找');
  await click('查找');
  await action('详情').first().click();
  await dialog.getByText(/列 2 · 索引 0/).waitFor();
  await action('固定 test.sqlite / items').waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
  await page.evaluate(()=>test.mount('mssql',true));
  await page.getByText('暂无可见数据库',{exact:true}).waitFor();
  assert.equal(await button('在线查找').count(),0);
  assert.deepEqual(errors,[]);
  console.log('Online catalog passed: deferred and empty tree, literal column matches, cancellation, precise resolve, cache isolation and manual loading.');
} finally { await browser.close(); }

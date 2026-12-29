// Exercise the actual grid and dialogs, keeping synthetic reads and copies entirely in Chromium.
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {build} from 'esbuild';
import {build as buildCss} from 'vite';

const bundle=await build({
  stdin:{loader:'tsx',resolveDir:process.cwd(),contents:`
    import React from 'react';
    import {createRoot} from 'react-dom/client';
    import {TableDataTab} from './src/renderer/components/workbench/TableDataTab';
    import {useAppStore} from './src/renderer/store/useAppStore';
    const log=window.test={reads:[],copies:[],exports:[],writes:0};
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{log.copies.push(text);}}});
    const rows=[
      {id:'A01',name:'双叶青',price:12,note:null},
      {id:'B02',name:'高山绿',price:2,note:''},
      {id:'C03',name:'雪芽绿',price:100,note:'NULL'},
      {id:'D04',name:'白牡丹',price:-8,note:"O'Brien [.*] %_"},
      {id:'E05',name:'铁观音',price:3,note:'00123'},
    ];
    const columns=['id','name','price','note'].map(name=>({
      name,type:name==='price'?'INTEGER':'TEXT',primaryKey:name==='id',nullable:name==='note'}));
    window.nexusApi={io:{
      onProgress:()=>()=>{},
      exportData:async req=>{log.exports.push(req);return {canceled:true};},
    },sql:{applyMutations:async()=>{log.writes++;throw Error('Unexpected write');},getTableData:async req=>{
      log.reads.push(req);
      if(log.fail){log.fail=false;throw Error('模拟加载中断');}
      const result=req.page===2?[{id:'F06',name:'茉莉花',price:7,note:''}]:
        req.whereClause==='price > 20'?[rows[2]]:rows;
      return {columns,rows:structuredClone(result),page:req.page,pageSize:req.pageSize,
        totalRows:req.whereClause==='price > 20'?1:6,durationMs:1};
    }}};
    const tab={id:'grid',connectionId:'a',database:'demo',table:'tea',dbType:'sqlite',kind:'sql-table'};
    useAppStore.setState({connections:[{id:'a',name:'demo',type:'sqlite',env:'local',updatedAt:'1'}],
      settings:{...useAppStore.getState().settings,defaultPageSize:5},
      statuses:{a:{status:'connected'}},tabs:[tab],activeTabId:tab.id,page:'workbench',agentPanelOpen:false});
    createRoot(document.getElementById('root')).render(<TableDataTab tab={tab}/>);
  `},bundle:true,write:false,outdir:'test-output',define:{'process.env.NODE_ENV':'"development"'},
});
const styles=await buildCss({logLevel:'error',build:{write:false,rollupOptions:{input:'src/renderer/index.css'}}});
const browser=await chromium.launch();
try {
  const page=await browser.newPage({viewport:{width:980,height:650}});
  page.setDefaultTimeout(4000);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('http://localhost/',r=>r.fulfill({contentType:'text/html',
    body:'<!doctype html><html lang="zh-CN"><body><div id="root" style="height:100vh"></div></body></html>'}));
  await page.goto('http://localhost/');
  await page.addStyleTag({content:styles.output.find(x=>x.fileName.endsWith('.css')).source});
  await page.addScriptTag({content:bundle.outputFiles.find(x=>x.path.endsWith('.js')).text});
  const field=name=>page.getByLabel(name,{exact:true});
  const button=name=>page.getByRole('button',{name,exact:true});
  const click=name=>button(name).click();
  const search=field('本页搜索'),column=field('本页字段'),value=field('本页值'),sort=field('本页排序');
  const reads=()=>page.evaluate(()=>test.reads);
  const ids=async expected=>{
    const cells=page.locator('tbody tr td:nth-child(3)');
    assert.deepEqual(await cells.allTextContents(),expected);
  };
  const count=(n,total=5)=>page.getByText('本页 '+n+' / '+total+' 行',{exact:true}).waitFor();
  const dialog=page.getByRole('dialog');
  const measureGrid=async state=>{
    const height=await page.getByRole('table').evaluate(node=>node.parentElement.clientHeight);
    console.log(state+' 420x570 grid height '+height+'px');
    assert.ok(height>=120,'Room for the header and several rows');
  };
  const clear=async()=>{
    await click('退出本页查找');
    assert.equal(await search.count(),0);
  };
  const original=['A01','B02','C03','D04','E05'];
  const visible=page.locator('thead').getByRole('checkbox');
  const hidden=n=>page.getByText('已选中 '+n+' 行未显示',{exact:true}).waitFor();
  const row=id=>page.locator('tbody tr').filter({has:page.getByRole('cell',{name:id,exact:true})});
  await page.getByRole('cell',{name:'A01'}).waitFor();
  await field('WHERE').fill('price >= -10');
  await click('筛选');
  await page.waitForFunction(()=>test.reads.at(-1).whereClause==='price >= -10');
  const initial=await reads();
  const find=button('本页查找');
  const focused=control=>control.evaluate(el=>el===document.activeElement);
  await find.focus();
  await page.keyboard.press('Control+f');
  await count(5);
  assert.ok(await focused(search));
  await search.fill('绿');
  await search.press('Escape');
  assert.equal(await search.count(),0);
  assert.ok(await focused(find));
  await click('本页查找');
  await count(5);
  await search.fill('绿');
  await count(2);
  await ids(['B02','C03']);
  await search.fill("O'Brien [.*] %_");
  await count(1);
  await ids(['D04']);
  await search.fill('00123');
  await ids(['E05']);
  await search.fill('nothing-matches');
  await count(0);
  await ids([]);
  await search.fill('');
  await count(5);

  // Null, the empty string, literal NULL and a zero-prefixed code are distinct.
  await column.selectOption('note');
  const labels=await value.locator('option').allTextContents();
  assert.equal(labels.filter(x=>x==='NULL').length,1);
  const literal=labels.find(s=>s.includes('NULL')&&s!=='NULL');
  assert.ok(literal);
  await sort.selectOption('asc');
  await ids(['B02','E05','C03','D04','A01']);
  await sort.selectOption('desc');
  await ids(['D04','C03','E05','B02','A01']);
  await search.fill("o'brien [.*]");
  await ids(['D04']);
  await search.fill('');
  for (const [label,id] of [['NULL','A01'],['空字符串','B02'],[literal,'C03'],['00123','E05']]) {
    await value.selectOption({label});
    await count(1);
    await ids([id]);
  }
  await clear();
  await ids(original);
  await click('本页查找');
  assert.equal(await search.inputValue(),'');
  assert.equal(await column.inputValue(),'');

  // Numeric order, including negatives. Editing a sort key must not move the
  // row or cause a mutation against the visible position instead of its ID.
  await column.selectOption('price');
  await sort.selectOption('desc');
  await ids(['C03','A01','E05','B02','D04']);
  await sort.selectOption('asc');
  const asc=['D04','B02','E05','A01','C03'];
  await ids(asc);
  await row('D04').getByRole('cell',{name:'-8',exact:true}).dblclick();
  await field('编辑 price').fill('99');
  await field('编辑 price').press('Enter');
  await ids(asc);
  await row('D04').getByRole('cell',{name:'99',exact:true}).waitFor();
  await search.fill('-8');
  await ids(['D04']);
  await search.fill('99');
  await count(0);
  await page.getByText('1 项暂存变更未显示').waitFor();
  await click('下一页');
  await dialog.getByText(/包括本页查找未显示的 1 项变更/).waitFor();
  await click('取消');
  assert.equal(await search.inputValue(),'99');
  await click('提交变更');
  await dialog.getByText(/待提交变更/).waitFor();
  assert.equal(await page.evaluate(()=>test.writes),0);
  const sql=await dialog.locator('pre').textContent();
  assert.match(sql,/UPDATE [\s\S]*99[\s\S]*D04/i);
  assert.doesNotMatch(sql,/A01/);
  const closePreview=()=>dialog.getByText('关闭',{exact:true}).click();
  await closePreview();
  await search.fill('');
  await click('撤销');
  await ids(asc);
  await row('D04').getByRole('cell',{name:'-8',exact:true}).waitFor();
  await click('重做');
  await row('D04').getByRole('cell',{name:'99',exact:true}).waitFor();
  await click('撤销');
  await sort.selectOption('');
  await ids(original);
  await column.selectOption('name');
  await sort.selectOption('asc');
  await search.fill('绿');
  await ids(['C03','B02']);
  await search.fill('');

  // A hidden selection remains actionable. The header operates on visible rows only.
  await field('选择第 1 行').check();
  await search.fill('绿');
  await hidden(1);
  await field('选择第 2 行').check();
  await click('取消隐藏行勾选');
  assert.equal(await button('取消隐藏行勾选').count(),0);
  await search.fill('');
  assert.ok(!await field('选择第 1 行').isChecked());
  assert.ok(await field('选择第 2 行').isChecked());
  await field('选择第 2 行').uncheck();
  await field('选择第 1 行').check();
  await search.fill('绿');
  assert.ok(!await visible.isChecked());
  await visible.check();
  assert.ok(await field('选择第 2 行').isChecked());
  assert.ok(await field('选择第 3 行').isChecked());
  await visible.uncheck();
  await hidden(1);
  await field('选择第 2 行').check();
  await search.fill('高山绿');
  await count(1);
  assert.ok(await visible.isChecked());
  await hidden(1);
  await click('复制选中行');
  assert.deepEqual(await page.evaluate(()=>test.copies),['A01\t双叶青\t12\tNULL\nB02\t高山绿\t2\t']);

  // Verify actual IPC parameters for all three scopes without writing any export.
  await click('导出');
  assert.ok(await field('选中行（2 行）').isChecked());
  const save=async index=>{
    await click('选择路径并导出');
    await page.waitForFunction(n=>test.exports.length===n,index);
    return page.evaluate(()=>test.exports.at(-1));
  };
  const selected=await save(1);
  assert.equal(selected.scope,'selected');
  assert.deepEqual(selected.rows.map(r=>r.id),['A01','B02']);
  await field('当前页（5 行）').check();
  const all=await save(2);
  assert.equal(all.scope,'page');
  assert.deepEqual(all.rows.map(r=>r.id),original);
  await field('全部匹配行（6 行）').check();
  const matching=await save(3);
  assert.equal(matching.scope,'matching');
  assert.equal(matching.filter.whereClause,'price >= -10');
  assert.equal(matching.filter.totalRows,6);
  assert.equal(matching.filter.sortColumn,undefined);
  await click('取消');
  await click('标记删除 (2)');
  await page.setViewportSize({width:420,height:570});
  await measureGrid('pending deletions');
  await page.setViewportSize({width:980,height:650});
  await click('预览 SQL (2)');
  const deletes=await dialog.locator('pre').allTextContents();
  assert.equal(deletes.length,2);
  assert.ok(deletes.every(s=>/DELETE FROM/i.test(s)));
  assert.match(deletes.join(' '),/A01/);
  assert.match(deletes.join(' '),/B02/);
  assert.doesNotMatch(deletes.join(' '),/C03|D04|E05/);
  await closePreview();
  await click('撤销');
  await clear();
  await ids(original);
  assert.equal(await field('WHERE').inputValue(),'price >= -10');
  assert.deepEqual(await reads(),initial);

  // Empty or failed loads must not substitute a different dataset.
  await click('本页查找');
  await column.selectOption('price');
  await sort.selectOption('desc');
  await search.fill('1');
  await ids(['C03','A01']);
  await page.evaluate(()=>{test.fail=true;});
  await click('下一页');
  await page.getByText(/模拟加载中断/).waitFor();
  await ids(['C03','A01']);
  assert.equal(await sort.inputValue(),'desc');
  assert.equal(await column.inputValue(),'price');
  assert.equal(await search.inputValue(),'1');
  await click('下一页');
  await page.getByRole('cell',{name:'F06'}).waitFor();
  assert.equal(await search.count(),0);
  assert.equal((await reads()).at(-1).page,2);
  assert.equal((await reads()).at(-1).sortColumn,undefined);
  await click('本页查找');
  await count(1,1);
  await search.fill('高山绿');
  await count(0,1);
  await field('WHERE').fill('price > 20');
  await click('筛选');
  await page.getByRole('cell',{name:'C03'}).waitFor();
  assert.equal(await search.count(),0);
  assert.equal((await reads()).at(-1).whereClause,'price > 20');
  assert.equal((await reads()).at(-1).page,1);
  assert.equal((await reads()).length,initial.length+3);

  const baseline=await reads();
  for(const theme of ['light','dark']){
    await page.setViewportSize({width:420,height:570});
    await page.evaluate(t=>{document.documentElement.dataset.cbTheme=t;},theme);
    await button('本页查找').focus();
    await page.keyboard.press('Enter');
    await count(1,1);
    await column.selectOption('price');
    await sort.selectOption('asc');
    await search.fill('x'.repeat(100));
    await count(0,1);
    await measureGrid(theme);
    for(const control of [search,column,value,sort,button('退出本页查找')]){
      assert.ok(await control.isVisible());
      assert.ok(await control.evaluate(n=>{
        const {left,right}=n.getBoundingClientRect();
        return left>=0 && right<=innerWidth;
      }));
    }
    await clear();
  }
  assert.deepEqual(await reads(),baseline);
  assert.equal(await page.evaluate(()=>test.writes),0);
  assert.deepEqual(errors,[]);
  console.log('PASS local search, distinct values, numeric sort, original row edits, hidden selection, export scopes, reload and narrow themes');
} finally {await browser.close();}

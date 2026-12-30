// Exercise the grid and native modal in Chromium without touching the system clipboard.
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
    const root=createRoot(document.getElementById('root'));
    const log=window.test={reads:[],copies:[]};
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{
      if(log.deny)throw Error('private-clipboard-error '+text);
      if(log.wait)await new Promise(resolve=>{log.resume=resolve;});
      log.copies.push(text);
    }}});
    window.nexusApi={sql:{getTableData:async req=>{
      log.reads.push(req);
      return {columns:['id','name','note'].map(name=>({name,type:'TEXT',primaryKey:name==='id',nullable:name==='note'})),
        rows:[{id:'00123',name:'original',note:null}],page:req.page,pageSize:req.pageSize,totalRows:101,durationMs:1};
    }}};
    log.open=type=>{
      const tab={id:type,connectionId:type,database:'demo',table:'customers',dbType:type,kind:'sql-table'};
      useAppStore.setState({connections:[{id:type,name:'sample',type,env:'local',updatedAt:'1'}],
        statuses:{[type]:{status:'connected'}},tabs:[tab],activeTabId:type});
      root.render(<TableDataTab key={type} tab={tab}/>);
    };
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
    body:'<!doctype html><html lang="zh-CN"><body><div id="root"></div></body></html>'}));
  await page.goto('http://localhost/');
  await page.addStyleTag({content:styles.output.find(x=>x.fileName.endsWith('.css')).source});
  await page.addScriptTag({content:bundle.outputFiles.find(x=>x.path.endsWith('.js')).text});
  const dialog=page.getByRole('dialog',{name:'组合筛选'});
  const field=name=>page.getByLabel(name,{exact:true});
  const button=name=>page.getByRole('button',{name,exact:true});
  const click=name=>button(name).click();
  const copy=button('复制 WHERE');
  const reads=()=>page.evaluate(()=>test.reads);
  const copies=()=>page.evaluate(()=>test.copies);
  const rows=field('选择第 101 行');
  await page.evaluate(()=>test.open('sqlite'));
  await field('WHERE').fill('id IS NOT NULL');
  await click('筛选');
  const header=page.getByRole('columnheader',{name:/^name/});
  await header.getByRole('button').click();
  await click('下一页');
  await rows.check();
  await page.getByRole('cell',{name:'original',exact:true}).dblclick();
  await field('编辑 name').fill('draft');
  await field('编辑 name').press('Enter');
  await button('预览 SQL (1)').waitFor();
  const initial=await reads();
  assert.equal(initial.at(-1).page,2);
  assert.equal(initial.at(-1).sortColumn,'name');
  assert.equal(initial.at(-1).whereClause,'id IS NOT NULL');
  await click('组合筛选');
  await field('字段 1').selectOption('name');
  await field('条件值 1').fill("O'Brien");
  await click('添加条件');
  await field('条件值 2').fill('00123');
  await click('添加条件');
  await field('字段 3').selectOption('note');
  await field('运算符 3').selectOption('IS NULL');
  const expected=`WHERE "name" = 'O''Brien' AND "id" = '00123' AND "note" IS NULL`;
  assert.equal(await dialog.locator('pre').textContent(),expected);
  await copy.focus();
  await page.keyboard.press('Enter');
  assert.deepEqual(await copies(),[expected]);
  assert.ok(await dialog.isVisible());
  await dialog.getByRole('status').filter({hasText:'已复制 WHERE'}).waitFor();
  await field('条件关系').selectOption('OR');
  assert.equal(await dialog.getByText('已复制 WHERE').count(),0);
  for(const value of ['x;','/*comment*/','path\\name']){
    await field('条件值 1').fill(value);
    assert.equal(await dialog.locator('pre').count(),0);
    assert.ok(await copy.isDisabled());
    assert.ok(await button('应用筛选').isDisabled());
  }
  assert.deepEqual(await copies(),[expected]);
  await field('条件值 1').fill('李');
  await page.evaluate(()=>{test.deny=true;});
  await copy.click();
  await dialog.getByText(/复制失败.*手动/).waitFor();
  assert.doesNotMatch(await dialog.innerText(),/private-clipboard-error/);
  assert.equal(await field('条件值 1').inputValue(),'李');
  assert.equal(await dialog.locator('pre').evaluate(node=>getComputedStyle(node).userSelect),'text');
  assert.deepEqual(await copies(),[expected]);
  await page.evaluate(()=>{test.deny=false;test.wait=true;});
  await copy.click();
  await page.waitForFunction(()=>!!test.resume);
  assert.ok(await copy.isDisabled());
  await field('条件值 2').fill('0456');
  await page.evaluate(()=>{test.wait=false;test.resume();});
  await page.waitForFunction(()=>test.copies.length===2);
  assert.equal(await dialog.getByText(/已复制 WHERE|复制失败/).count(),0);
  await copy.click();
  assert.deepEqual(await copies(),[expected,
    `WHERE "name" = '李' OR "id" = '00123' OR "note" IS NULL`,
    `WHERE "name" = '李' OR "id" = '0456' OR "note" IS NULL`,
  ]);
  await click('取消');
  assert.deepEqual(await reads(),initial);
  assert.equal(await field('WHERE').inputValue(),'id IS NOT NULL');
  assert.ok(await rows.isChecked());
  assert.ok(await button('预览 SQL (1)').isEnabled());
  assert.ok(await page.getByRole('cell',{name:'draft',exact:true}).isVisible());
  assert.equal(await header.getAttribute('aria-sort'),'ascending');
  await click('导出');
  assert.ok(await field('选中行（1 行）').isChecked());
  await field('全部匹配行（101 行）').check();
  await page.getByText('WHERE id IS NOT NULL',{exact:true}).waitFor();
  await click('取消');
  assert.deepEqual(await reads(),initial);
  await click('撤销');
  assert.ok(await button('重做').isEnabled());
  await click('重做');
  assert.ok(await page.getByRole('cell',{name:'draft',exact:true}).isVisible());
  await page.evaluate(()=>{test.open('mysql');document.documentElement.dataset.cbTheme='dark';});
  await page.getByRole('cell',{name:'original',exact:true}).waitFor();
  await click('组合筛选');
  await page.setViewportSize({width:390,height:490});
  await field('条件值 1').fill('00083');
  await click('添加条件');
  await field('字段 2').selectOption('name');
  await field('运算符 2').selectOption('LIKE');
  await field('条件值 2').fill("O'Brien%");
  await copy.click();
  const mysql="WHERE `id` = '00083' AND `name` LIKE 'O''Brien%'";
  assert.equal((await copies()).at(-1),mysql);
  assert.equal(await dialog.locator('pre').textContent(),mysql);
  assert.ok(await dialog.evaluate(d=>[d,d.querySelector('.cbui-dialog-body')].every(n=>n.scrollWidth<=n.clientWidth)));
  const beforeApply=await reads();
  await click('应用筛选');
  await dialog.waitFor({state:'hidden'});
  assert.equal((await reads()).length,beforeApply.length+1);
  assert.equal((await reads()).at(-1).whereClause,mysql.slice(6));
  assert.deepEqual(errors,[]);
  console.log('PASS SQLite and MySQL WHERE copy, failure recovery, stale results, keyboard and grid state');
} finally {await browser.close();}

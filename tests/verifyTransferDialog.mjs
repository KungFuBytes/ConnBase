// Exercise the real grid, store and native dialog in Chromium, with an isolated IPC test double.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { build } from 'esbuild';
import { build as buildCss } from 'vite';

const bundle = await build({
  stdin: { loader: 'tsx', resolveDir: process.cwd(), contents: `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { TableDataTab } from './src/renderer/components/workbench/TableDataTab';
    import { useAppStore } from './src/renderer/store/useAppStore';
    const table = { name: 'orders_copy', type: 'table' };
    const extra=['items','messages'].map(name=>({name,type:'table'}));
    const tree = { databases: [{ name: 'archive', schemas: [{ name: 'public', tables: [table,...extra,{name:'other',type:'view'}] }] }] };
    const sourceTree={databases:[{name:'sales',tables:[{name:'orders',type:'table'},...extra]}]};
    const connections = [
      {id:'a',name:'原库',type:'mysql',readOnly:true},
      {id:'b',name:'生产库'.repeat(50),type:'postgresql',env:'prod'},
      {id:'c',name:'测试库',type:'sqlite'},
      {id:'d',name:'只读',type:'mysql',readOnly:true},
      {id:'e',name:'未连接',type:'mysql'},
      {id:'f',name:'缓存',type:'redis'},
    ].map(c => ({updatedAt:'1',env:'dev',...c}));
    const statuses = Object.fromEntries(connections.map(c => [c.id,{status:c.id==='e'?'disconnected':'connected'}]));
    useAppStore.setState({ connections, statuses, sqlTrees: { a:sourceTree, b:tree, c:tree } });
    const tab = { id:'s',connectionId:'a',kind:'sql-table',dbType:'mysql',database:'sales',table:'orders' };
    const cols = names => names.map((name,i) => ({name,type:'TEXT',primaryKey:i===0,nullable:i>0,defaultValue:null}));
    const handlers = new Set();
    const log = window.transferTest = { calls: [], stopped: [], listeners: () => handlers.size,
      reconnect: () => useAppStore.setState({statuses:{...statuses,b:{status:'connected'}}}),
    };
    window.nexusApi = {
      sql: {
        getTableData: async req => ({columns: cols(['id','name','note']),rows:req.whereClause==='0'?[]:[{id:'001',name:'陈',note:null}],
          page:1,pageSize:100,totalRows:req.whereClause==='0'?0:req.whereClause?2:3,durationMs:1}),
        getTableStructure: async (id,database,table,schema) => {
          if (log.failRead) { log.failRead=false; throw Error('读取失败，请重试'); }
          return { database,table,schema,columns:cols(['id','nickname','note']) };
        },
        getSchemaTree: async () => tree,
      },
      io: {
        exportTransferReport:async token=>{log.saved=token;return true;},
        transferBatch:async req=>{
          (log.batchCalls??=[]).push(req);
          if (req.action==='preview' && log.batchCalls.length===1) return {kind:'error',message:'第 2 张表存在主键冲突'};
          if (req.action==='preview') log.batch=req.items;
          if (req.action==='retry') log.batch=log.batch.slice(2);
          const tables=log.batch.map(item=>({sourceTable:item.source.table,targetTable:item.target.table,total:2,
            sample:[{id:'001',nickname:'temporary',note:null}]}));
          if (req.action!=='apply') return {kind:'preview',preview:{token:'batch-'+tables.length,tables}};
          return {kind:'report',report:{completedAt:new Date().toISOString(),reportToken:'report-'+tables.length,
            checks:tables.map((t,i)=>({sourceTable:t.sourceTable,targetTable:t.targetTable,expectedRows:t.total,
              verifiedRows:i?null:t.total,status:['committed','failed','not-run'][i]}))}};
        },
        onProgress: handler => { handlers.add(handler); return () => handlers.delete(handler); },
        cancelJob: async requestId => { log.stopped.push(requestId); log.resume?.({canceled:true,success:false}); },
        transferData: async req => {
          log.calls.push(req);
          if (log.hold) {
            const phase = req.action==='preview'?'preview':'write';
            handlers.forEach(fn => fn({requestId:req.requestId,phase,rows:1,total:2}));
            handlers.forEach(fn => fn({requestId:'another',phase:'commit',rows:888}));
            log.committing = () => handlers.forEach(fn => fn({requestId:req.requestId,phase:'commit',rows:2,total:2}));
            return await new Promise(resolve => { log.resume = resolve; });
          }
          if (req.action==='preview') return {success:true,preview:{token:'preview-'+log.calls.length,total:2,
            sample:[{id:'001',nickname:'陈',note:null},{id:'002',nickname:'文'.repeat(400),note:''}]}};
          if (log.conflict) return {success:false,error:'主键冲突，已回滚。'};
          return {success:true,rowCount:2,reportToken:'single'};
        },
      }
    };
    createRoot(document.getElementById('root')).render(<React.StrictMode><TableDataTab tab={tab}/></React.StrictMode>);
  ` },
  bundle: true, write: false, outdir: 'test-output', define: { 'process.env.NODE_ENV': '"development"' },
});
const styles = await buildCss({ logLevel:'error', build:{write:false,rollupOptions:{input:'src/renderer/index.css'}} });
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1000, height: 680 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('http://localhost/', r => r.fulfill({contentType:'text/html',body:'<!doctype html><html lang="zh-CN"><body><div id="root"></div></body></html>'}));
  await page.goto('http://localhost/');
  await page.addStyleTag({ content: styles.output.find(a => a.fileName.endsWith('.css')).source });
  await page.addStyleTag({ content: bundle.outputFiles.find(a => a.path.endsWith('.css')).text });
  await page.addScriptTag({ content: bundle.outputFiles.find(a => a.path.endsWith('.js')).text });
  const button = name => page.getByRole('button', { name, exact: true });
  const click = name => button(name).click();
  const field = name => page.getByLabel(name,{exact:true});
  const dialog = page.getByRole('dialog');
  const assertFits = async () => assert.ok(await dialog.evaluate(d => [d,d.querySelector('.cbui-dialog-body')]
    .every(n => n.scrollWidth <= n.clientWidth)));
  const choose = async (id, retry = false) => {
    await field('目标连接').selectOption(id);
    await field('目标库').selectOption('archive');
    await field('目标 Schema').selectOption('public');
    assert.equal(await field('目标表').locator('option[value="other"]').count(), 0);
    await field('目标表').selectOption('orders_copy');
    if (retry) {
      await dialog.getByText(/读取失败，请重试/).waitFor();
      assert.ok(await button('预览传输').isDisabled());
      await click('重试读取表结构');
    }
    await field('name 的目标字段').waitFor();
  };
  await page.getByRole('cell',{name:'001'}).waitFor();
  await field('选择第 1 行').check();
  assert.ok(await button('跨库传输').isDisabled());
  await field('选择第 1 行').uncheck();
  await field('WHERE').fill("name IS NOT NULL");
  assert.ok(await button('跨库传输').isDisabled());
  await click('筛选');
  await click('跨库传输');
  assert.ok(await field('目标连接').evaluate(n => document.activeElement===n));
  assert.deepEqual(await field('目标连接').locator('option').evaluateAll(list => list.map(x=>x.value)),['','b','c']);
  await choose('b');
  assert.ok(await button('预览传输').isDisabled());
  await field('name 的目标字段').selectOption('note');
  assert.ok(await button('预览传输').isDisabled());
  await field('name 的目标字段').selectOption('nickname');
  await field('note 的目标字段').selectOption({label:'跳过字段'});
  assert.ok(await button('预览传输').isEnabled());
  await field('note 的目标字段').selectOption('note');
  await click('记住映射');
  await click('预览传输');
  await dialog.getByText('"001"', {exact:true}).waitFor();
  assert.deepEqual(await page.evaluate(() => transferTest.calls[0].filter),
    { whereClause:'name IS NOT NULL',sortColumn:undefined,sortDirection:'ASC',totalRows:2 });
  assert.deepEqual(await page.evaluate(() => transferTest.calls[0].mapping), [
    {source:'id',target:'id'},{source:'name',target:'nickname'},{source:'note',target:'note'},
  ]);
  await field('确认目标表名').fill('orders');
  assert.ok(await button('确认追加 2 行').isDisabled());
  await field('确认目标表名').fill('orders_copy');
  assert.ok(await button('确认追加 2 行').isEnabled());
  await page.evaluate(() => { document.documentElement.dataset.cbTheme='dark'; });
  await page.setViewportSize({width:390,height:470});
  await field('预览记录').selectOption('1');
  await dialog.getByText('文'.repeat(40),{exact:false}).waitFor();
  await assertFits();
  await click('调整映射');
  assert.equal(await button('确认追加 2 行').count(),0);
  await page.evaluate(() => { transferTest.hold=true; });
  await click('预览传输');
  await dialog.getByText(/1 \/ 2 行/).waitFor();
  await page.keyboard.press('Escape');
  await click('停止传输');
  await dialog.getByText(/已取消/).waitFor();
  assert.ok(await page.evaluate(() => transferTest.stopped[0]===transferTest.calls[1].requestId));
  await page.evaluate(() => { transferTest.hold=false; });
  await click('预览传输');
  await field('确认目标表名').fill('orders_copy');
  await page.evaluate(() => transferTest.reconnect());
  await dialog.getByText(/连接已变化/).waitFor();
  assert.ok(await button('确认追加 2 行').isDisabled());
  await page.keyboard.press('Escape');
  assert.ok(await button('跨库传输').evaluate(n => n===document.activeElement));
  assert.equal(await page.evaluate(() => transferTest.listeners()),0);
  await click('跨库传输');
  await choose('c');
  await click('套用映射');
  assert.equal(await field('name 的目标字段').inputValue(),'nickname');
  await assertFits();
  await field('数据范围').selectOption('table');
  await click('预览传输');
  await field('确认向目标表追加').check();
  await page.evaluate(() => { transferTest.conflict=true; });
  await click('确认追加 2 行');
  await dialog.getByText(/主键冲突，已回滚/).waitFor();
  assert.equal(await page.evaluate(() => transferTest.calls[3].filter),undefined);
  assert.equal(await page.evaluate(() => transferTest.calls[4].confirmTable),'orders_copy');
  assert.equal(await page.evaluate(() => transferTest.calls[4].token),'preview-4');
  assert.equal(await button('确认追加 2 行').count(),0);
  assert.equal(await field('name 的目标字段').inputValue(),'nickname');
  await page.evaluate(() => { transferTest.conflict=false; });
  await click('预览传输');
  await field('确认向目标表追加').check();
  await click('确认追加 2 行');
  await dialog.getByText(/已追加 2 行/).waitFor();
  assert.equal(await page.evaluate(() => transferTest.calls.length),7);
  await click('导出校验记录');
  assert.equal(await page.evaluate(()=>transferTest.saved),'single');
  await click('返回表格');
  await click('跨库传输');
  await choose('b');
  await click('套用映射');
  await click('添加更多表');
  assert.ok(await button('预检批次').isDisabled());
  for (const name of ['items','messages']) {
    await field('新增源表').selectOption(name);
    assert.equal(await field('新增目标表').inputValue(),name);
    await click('读取字段');
    await click('加入批次');
  }
  await assertFits();
  await click('预检批次');
  await dialog.getByText(/第 2 张表存在主键冲突/).waitFor();
  await click('预检批次');
  await field('确认第 1 张目标表名').fill('orders_copy');
  await field('确认第 2 张目标表名').fill('items');
  assert.ok(await button('确认追加 3 张表').isDisabled());
  await field('确认第 3 张目标表名').fill('messages');
  await assertFits();
  await click('确认追加 3 张表');
  await dialog.getByText('未执行',{exact:true}).waitFor();
  await dialog.getByText('失败',{exact:true}).waitFor();
  await dialog.getByText('已提交',{exact:true}).waitFor();
  await assertFits();
  await click('导出校验记录');
  assert.equal(await page.evaluate(()=>transferTest.saved),'report-3');
  await click('重新预检 1 张未执行表');
  assert.ok(await button('确认追加 1 张表').isDisabled());
  await field('确认第 1 张目标表名').fill('messages');
  await click('确认追加 1 张表');
  await dialog.getByText('本次各表已回读校验并提交。').waitFor();
  const batch=await page.evaluate(()=>transferTest.batchCalls);
  assert.deepEqual(batch[0].items.map(item=>item.filter?.totalRows),[2,undefined,undefined]);
  assert.deepEqual(batch[2].confirmTables,['orders_copy','items','messages']);
  assert.deepEqual(batch[3].reportToken,'report-3');
  assert.deepEqual(batch[4].confirmTables,['messages']);
  assert.equal(batch[4].items,undefined);
  await click('关闭批次');
  await field('WHERE').fill('0');
  await click('筛选');
  await page.evaluate(() => { transferTest.failRead=true; });
  await click('跨库传输');
  await choose('c', true);
  await click('套用映射');
  assert.ok(await button('预览传输').isDisabled());
  await dialog.getByText(/没有匹配行/).waitFor();
  await field('数据范围').selectOption('table');
  await click('预览传输');
  await field('确认向目标表追加').check();
  await page.evaluate(() => { transferTest.hold=true; });
  await click('确认追加 2 行');
  await dialog.getByText(/写入中/).waitFor();
  await click('停止传输');
  await dialog.getByText(/已取消/).waitFor();
  assert.ok(await page.evaluate(() => transferTest.stopped[1]===transferTest.calls[8].requestId));
  await page.evaluate(() => { transferTest.hold=false; });
  await click('预览传输');
  await field('确认向目标表追加').check();
  await page.evaluate(() => { transferTest.hold=true; });
  await click('确认追加 2 行');
  await dialog.getByText(/写入中/).waitFor();
  await page.evaluate(() => transferTest.committing());
  await dialog.getByText(/提交中/).waitFor();
  assert.ok(await button('停止传输').isDisabled());
  await page.keyboard.press('Escape');
  await page.evaluate(() => transferTest.resume({success:true,rowCount:2}));
  await dialog.getByText(/已追加 2 行/).waitFor();
  await click('返回表格');
  assert.equal(await page.evaluate(() => transferTest.listeners()),0);
  assert.equal(await page.evaluate(() => new Set(transferTest.calls.map(req => req.requestId)).size),11);
  assert.deepEqual(errors,[]);
  console.log('PASS — transfer scope, mapping, confirmation, cancellation, conflict, session changes, focus and dark narrow layout');
} finally {
  await browser.close();
}

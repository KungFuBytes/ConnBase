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
    import { TransferDialog } from './src/renderer/components/workbench/TransferDialog';
    import { Sidebar } from './src/renderer/components/layout/Sidebar';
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
    function preview({mode},selfReference=false) {
      // In a tree, note points to the parent id. The child is read before its parent.
      const sample=[{id:'001',nickname:'陈',note:selfReference?'002':null},
        {id:'002',nickname:'文'.repeat(400),note:selfReference?null:''}];
      const actions=log.same?['unchanged','unchanged']:{
        append:['insert','insert'],skip:['skip','skip'],update:['update','skip'],upsert:['insert','update']
      }[mode];
      const counts={insert:0,update:0,skip:0,unchanged:0};
      const decisions=actions.map((action,i)=>{
        counts[action]++;
        const before=action==='insert'||(action==='skip' && mode==='update')?null:
          action==='unchanged'?sample[i]:{...sample[i],nickname:'原值-'+(i+1)};
        return {action,before};
      });
      const verifiedReferences=selfReference && ['insert','update'].includes(actions[0]) ? 1 : 0;
      return {mode,counts,decisions,total:2,sample,selfReference,verifiedReferences};
    }
    window.nexusApi = {
      sql: {
        getTableData: async req => ({columns: cols(['id','name','note']),rows:req.whereClause==='0'?[]:[{id:'001',name:'陈',note:null}],
          page:1,pageSize:100,totalRows:req.whereClause==='0'?0:req.whereClause?2:3,durationMs:1}),
        getTableStructure: async (id,database,table,schema) => {
          log.reads?.push({id,database,table,schema});
          if (log.failRead) { log.failRead=false; throw Error('读取失败，请重试'); }
          if (log.reorderFields && id==='a') return {database,table,schema,columns:cols(['id','note','nickname'])};
          return { database,table,schema,columns:cols(['id','nickname','note']) };
        },
        getSchemaTree: async () => tree,
      },
      io: {
        exportTransferReport:async token=>{log.saved=token;return true;},
        transferRecovery:async request=>{
          log.recordCalls.push(request);
          if (log.failRecovery) throw Error('private-recovery-data');
          if (request.action==='remove') log.receipt=undefined;
          if (request.action==='open' && log.wrongRevision) return [{...log.receipt,revision:'other'}];
          if (request.action==='open' && log.holdOpen) await new Promise(done=>{log.finishOpen=done;});
          return log.receipt ? [structuredClone(log.receipt)] : [];
        },
        transferBatch:async req=>{
          (log.batchCalls??=[]).push(req);
          if (req.action==='preview' && log.batchCalls.length===1) return {kind:'error',message:'第 2 张表存在主键冲突'};
          if (req.action==='preview') log.batch=[...req.items.slice(1),req.items[0]];
          if (req.action==='retry') log.batch=log.batch.slice(2);
          if (req.action==='resume') {
            log.batch=log.receipt.entries.filter(e=>e.status==='not-run').reverse().map(e=>e.item);
          }
          const tables=log.batch.map((item,i)=>{
            if (req.action==='retry') return {sourceTable:item.source.table,targetTable:item.target.table,
              ...preview(item,true),dependsOn:[],satisfiedParents:[],externalParents:[]};
            const plan=preview(item);
            return {sourceTable:item.source.table,targetTable:item.target.table,...plan,
              verifiedReferences:plan.counts.insert+plan.counts.update,
              dependsOn:i?[log.batch[i-1].target.table]:[],satisfiedParents:[],
              externalParents:i?[]:['"public"."'+'vendor'.repeat(30)+'"']};
          });
          // A satisfied edge may point either way. Only the remaining dependencies constrain the order.
          if (tables.length===3) {
            tables[0].satisfiedParents=[tables[2].targetTable];
            tables[2].satisfiedParents=[tables[0].targetTable];
          }
          if (tables.length===2) tables.forEach((table,i)=>{
            table.dependsOn=[];
            table.externalParents=[];
            table.satisfiedParents=[tables[1-i].targetTable];
          });
          if (log.bad==='driver') throw Error('private-parent-key');
          if (log.bad==='noEvidence') delete tables[1].verifiedReferences;
          if (log.bad==='noSelfFlag') delete tables[1].selfReference;
          if (log.bad==='fakeSelf') tables[1].selfReference='false';
          if (log.bad==='selfAsParent') {
            tables[1].selfReference=true;
            tables[1].dependsOn=[tables[1].targetTable];
          }
          if (log.bad==='negative') tables[1].verifiedReferences=-1;
          if (log.bad==='fraction') tables[1].verifiedReferences=0.5;
          if (log.bad==='rawKey') tables[1].verifiedReferences='private-parent-key';
          if (log.bad==='noParent') tables[1].dependsOn=[];
          if (log.bad==='noWrite') tables[0].verifiedReferences=1;
          if (log.bad==='legacy') {
            tables.unshift(tables.pop());
            for (const table of tables) {
              delete table.dependsOn;
              delete table.externalParents;
            }
          }
          if (log.bad==='missing') delete tables[0].dependsOn;
          if (log.bad==='missingSatisfied') delete tables[1].satisfiedParents;
          if (log.bad==='typeSatisfied') tables[1].satisfiedParents=tables[2].targetTable;
          if (log.bad==='invalidSatisfied') tables[1].satisfiedParents=[null];
          if (log.bad==='repeatSatisfied') tables[1].satisfiedParents=[tables[2].targetTable,tables[2].targetTable];
          if (log.bad==='outsideSatisfied') tables[1].satisfiedParents=['private-parent-key'];
          if (log.bad==='selfSatisfied') tables[1].satisfiedParents=[tables[1].targetTable];
          if (log.bad==='overlapSatisfied') tables[1].satisfiedParents=[tables[0].targetTable];
          if (log.bad==='duplicate') tables[1]=tables[0];
          if (log.bad==='forward') tables[0].dependsOn=[tables[1].targetTable];
          if (log.bad==='unknown') tables[1].dependsOn=['not-selected'];
          if (log.bad==='repeat') tables[1].dependsOn.push(tables[0].targetTable);
          if (log.bad==='external') tables[1].externalParents=[null];
          if (log.bad==='source') tables[0].sourceTable='orders';
          if (log.bad==='mode') tables[1].mode='append';
          if (req.action!=='apply') return {kind:'preview',preview:{token:'batch-'+tables.length,tables}};
          if (log.changed) return {kind:'error',message:'目标外键已变化，未写入任何表。',beforeWrite:true};
          if (log.badReport) tables.reverse();
          if (log.receipt) {
            for (const entry of log.receipt.entries) if (entry.status==='not-run') entry.status='committed';
            log.receipt.revision='after-write';
          }
          return {kind:'report',report:{completedAt:new Date().toISOString(),reportToken:'report-'+tables.length,
            ...(log.receipt?{recovery:{id:log.receipt.id,revision:log.receipt.revision}}:{}),
            checks:tables.map((t,i)=>{
              const expectedRows=t.counts.insert+t.counts.update;
              return {sourceTable:t.sourceTable,targetTable:t.targetTable,mode:t.mode,counts:t.counts,
                scope:log.batch[i].filter?'matching':'table',expectedRows,verifiedRows:i&&!log.batchFull?null:expectedRows,
                status:log.batchFull?'committed':['committed','failed','not-run'][i]};
            })}};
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
          if (req.action==='preview') {
            if (log.unsupported) return {success:false,error:'请升级目标连接器以支持按主键跳过或更新。'};
            if (log.rawError) throw Error('private-driver-payload');
            const plan={token:'preview-'+log.calls.length,...preview(req,log.selfReference)};
            if (log.omit) delete plan[log.omit];
            Object.assign(plan,log.forged);
            log.plan=plan;
            return {success:true,preview:plan};
          }
          if (log.conflict) return {success:false,error:'主键冲突，已回滚。'};
          if (log.drift) return {success:false,error:'目标数据已变化，请重新预览。'};
          return {success:true,rowCount:log.plan.counts.insert+log.plan.counts.update,reportToken:'single'};
        },
      }
    };
    const root=createRoot(document.getElementById('root'));
    log.connection=mode=>{
      const target={...connections[1],readOnly:mode==='readOnly',env:mode==='dev'?'dev':'prod'};
      useAppStore.setState({connections:[connections[0],target],statuses:{...statuses,
        b:{status:mode==='offline'?'disconnected':'connected'}}});
    };
    log.openHistory=()=>{
      log.connection('offline');
      useAppStore.setState({sidebarTab:'history',history:[],tabs:[]});
      const pair=(name,status)=>({status,item:{
        mode:'append',source:{connectionId:'a',database:'sales',table:name},
        target:{connectionId:'b',database:'archive',schema:'public',table:name+'_copy'},
        mapping:['id','nickname','note'].map(source=>({source,target:source})),
      }});
      log.receipt={id:'local-record',revision:'original',active:false,updatedAt:new Date().toISOString(),
        entries:['committed','failed','unknown','stopped','not-run'].map((status,i)=>pair(['done','bad','unclear','partial','orders'][i],status))};
      log.badReport=false;
      log.bad='';
      log.batchFull=true;
      log.reads=[];
      log.batchCalls=[];
      log.recordCalls=[];
      root.render(<Sidebar width={240}/>);
    };
    root.render(<React.StrictMode><TableDataTab tab={tab}/></React.StrictMode>);
    log.openPaste=({schema,table:chosen='',create=true,stale=false,partial=false})=>{
      const orders={name:'orders',type:'table'};
      const view={name:'orders',type:'view'};
      const schemas=[
        {name:'public',tables:[orders,table],views:[]},
        {name:'empty',tables:[],views:[]},
        {name:'views',tables:[table],views:[view]},
        {name:'duplicate',tables:[orders,orders,table],views:[]},
        {name:'ambiguous',tables:[orders,table],views:[view]},
        {name:'partial',tables:[orders]},
      ];
      const db={name:'archive',schemas:partial?[]:schemas};
      useAppStore.setState({sqlTrees:{a:sourceTree,b:{databases:[db]}}});
      const target={connectionId:'b',database:'archive',schema,table:chosen};
      const source={connectionId:'a',database:'sales',table:'orders'};
      const columns=cols(['id','nickname','note']);
      const onCreate=create ? entry=>log.created.push(entry) : undefined;
      log.created=[];
      log.reads=[];
      const show=expired=>root.render(<TransferDialog source={source} columns={columns} revision="1"
        paste={{target,stale:expired,onCreate}} onClose={()=>root.render(null)}/>);
      log.expirePaste=()=>show(true);
      show(stale);
    };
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
  assert.equal(await field('写入策略').inputValue(),'append');
  assert.ok(await button('预览传输').isDisabled());
  await field('name 的目标字段').selectOption('note');
  assert.ok(await button('预览传输').isDisabled());
  await field('name 的目标字段').selectOption('nickname');
  await field('note 的目标字段').selectOption({label:'跳过字段'});
  assert.ok(await button('预览传输').isEnabled());
  await field('note 的目标字段').selectOption('note');
  await click('记住映射');
  await page.evaluate(()=>{transferTest.selfReference=true;});
  await click('预览传输');
  const treeOrder=dialog.getByText('自引用 · 先写父行，再写子行',{exact:true});
  const evidence=dialog.getByText(/^已核对父键 \d+ 次$/);
  const intactReferences=async()=>{
    for (const line of [treeOrder,evidence]) {
      assert.ok(await line.evaluate(node=>node.scrollHeight<=parseFloat(getComputedStyle(node).lineHeight)+1),
        'Tree ordering and the number of checked parent keys must each fit on one line');
    }
  };
  await treeOrder.waitFor();
  await intactReferences();
  await dialog.getByText(/样本按源表读取顺序显示/).waitFor();
  assert.deepEqual(await evidence.allTextContents(),['已核对父键 1 次']);
  await dialog.getByText('"001"', {exact:true}).waitFor();
  await dialog.getByRole('row').filter({hasText:'note → note'}).getByText('"002"',{exact:true}).waitFor();
  assert.deepEqual(await page.evaluate(() => transferTest.calls[0].filter),
    { whereClause:'name IS NOT NULL',sortColumn:undefined,sortDirection:'ASC',totalRows:2 });
  assert.deepEqual(await page.evaluate(() => transferTest.calls[0].mapping), [
    {source:'id',target:'id'},{source:'name',target:'nickname'},{source:'note',target:'note'},
  ]);
  assert.equal(await page.evaluate(()=>transferTest.calls[0].mode),'append');
  await field('确认目标表名').fill('orders');
  assert.ok(await button('确认追加 2 行').isDisabled());
  await field('确认目标表名').fill('orders_copy');
  assert.ok(await button('确认追加 2 行').isEnabled());
  await page.evaluate(() => { document.documentElement.dataset.cbTheme='dark'; });
  await page.setViewportSize({width:390,height:470});
  await intactReferences();
  await field('预览记录').selectOption('1');
  await dialog.getByRole('row').filter({hasText:'id → id'}).getByText('"002"',{exact:true}).waitFor();
  await dialog.getByText('文'.repeat(40),{exact:false}).waitFor();
  await assertFits();
  await click('调整映射');
  assert.equal(await treeOrder.count(),0);
  assert.equal(await evidence.count(),0);
  await page.evaluate(()=>{transferTest.selfReference=false;});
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
    await field('新增表写入策略').selectOption(name==='items'?'skip':'update');
    await click('加入批次');
  }
  await assertFits();
  await click('预检批次');
  await dialog.getByText(/第 2 张表存在主键冲突/).waitFor();
  const persist = field('在本机加密保存续做记录');
  assert.equal(await persist.count(),0);
  await dialog.getByText(/批次包含筛选条件/).waitFor();
  for (const bad of ['legacy','missing','duplicate','forward','unknown','repeat','external','source','mode',
    'missingSatisfied','typeSatisfied','invalidSatisfied','repeatSatisfied','outsideSatisfied','selfSatisfied','overlapSatisfied',
    'driver','noEvidence','noSelfFlag','fakeSelf','selfAsParent','negative','fraction','rawKey','noParent','noWrite']) {
    await page.evaluate(bad=>{transferTest.bad=bad;},bad);
    await click('预检批次');
    await dialog.getByText(/预检表清单/).waitFor();
    assert.doesNotMatch(await dialog.innerText(),/private-parent-key|已核对父键/);
    assert.equal(await field('确认第 1 张目标表名').count(),0);
  }
  await page.evaluate(()=>{transferTest.bad='';});
  await click('预检批次');
  await dialog.getByText('1. items → items',{exact:true}).waitFor();
  await dialog.getByText('3. orders → orders_copy',{exact:true}).waitFor();
  await dialog.getByText(/需先处理的批内父表\s+messages/).waitFor();
  const satisfied=dialog.getByText(/^无需等待的批内父表/);
  assert.deepEqual(await satisfied.allTextContents(),['无需等待的批内父表　orders_copy','无需等待的批内父表　items']);
  await dialog.getByText(/无需等待的父表仍会传输.*非空引用.*已存在所需父键/).waitFor();
  await dialog.getByText(/批外父表.*"public"\."vendor/).waitFor();
  await dialog.getByText('写入前会再次核对父键，最终由数据库执行外键约束。').waitFor();
  await dialog.getByText('批外父表仅供核对，本次不会写入。').waitFor();
  assert.equal(await treeOrder.count(),0);
  assert.deepEqual(await evidence.allTextContents(),['已核对父键 0 次','已核对父键 1 次','已核对父键 2 次']);
  await field('确认第 1 张目标表名').fill('items');
  await dialog.getByText(/跳过 2 · 相同 0 · 预计写入 0 行/).waitFor();
  await field('第 1 张表写入策略').selectOption('upsert');
  assert.equal(await satisfied.count(),0);
  assert.equal(await evidence.count(),0);
  assert.equal(await field('确认第 1 张目标表名').count(),0);
  await dialog.getByText('1. orders → orders_copy',{exact:true}).waitFor();
  assert.equal(await field('第 2 张表写入策略').inputValue(),'upsert');
  await click('预检批次');
  await field('确认第 1 张目标表名').fill('items');
  await click('调整批次');
  await dialog.getByText('1. orders → orders_copy',{exact:true}).waitFor();
  await click('预检批次');
  assert.equal(await field('确认第 1 张目标表名').inputValue(),'');
  await dialog.getByText(/预计写入 5 行/).waitFor();
  assert.deepEqual(await evidence.allTextContents(),['已核对父键 2 次','已核对父键 1 次','已核对父键 2 次']);
  await dialog.getByText('字段映射与预览样本',{exact:true}).nth(1).click();
  await dialog.getByText('"原值-1"',{exact:true}).waitFor();
  await field('第 2 张表预览记录').selectOption('1');
  await dialog.getByText('目标无此主键 · 跳过，不写入').waitFor();
  await field('确认第 1 张目标表名').fill('orders_copy');
  await field('确认第 2 张目标表名').fill('items');
  await field('确认第 3 张目标表名').fill('messages');
  assert.ok(await button('确认写入 3 张表').isDisabled());
  await field('确认第 1 张目标表名').fill('items');
  await field('确认第 2 张目标表名').fill('messages');
  assert.ok(await button('确认写入 3 张表').isDisabled());
  await field('确认第 3 张目标表名').fill('orders_copy');
  await assertFits();
  await click('确认写入 3 张表');
  await dialog.getByText('未执行',{exact:true}).waitFor();
  await dialog.getByText('失败',{exact:true}).waitFor();
  await dialog.getByText('已提交',{exact:true}).waitFor();
  await assertFits();
  await click('导出校验记录');
  assert.equal(await page.evaluate(()=>transferTest.saved),'report-3');
  await click('重新预检 1 张未执行表');
  await treeOrder.waitFor();
  await dialog.getByText('已核对父键 1 次',{exact:true}).waitFor();
  await dialog.getByText(/样本按源表读取顺序显示/).waitFor();
  await dialog.getByText(/写入前会再次核对父键/).waitFor();
  assert.equal(await dialog.getByText(/批内父表|批外父表/).count(),0);
  assert.equal(await field('第 1 张表写入策略').inputValue(),'append');
  await dialog.getByText('WHERE name IS NOT NULL',{exact:true}).waitFor();
  assert.ok(await field('第 1 张表写入策略').isDisabled());
  assert.ok(await button('确认追加 1 张表').isDisabled());
  await field('确认第 1 张目标表名').fill('orders_copy');
  await click('确认追加 1 张表');
  await dialog.getByText('本次各表已完成校验，写入 2 行。').waitFor();
  await dialog.getByRole('cell',{name:'2 / 2',exact:true}).waitFor();
  const batch=await page.evaluate(()=>transferTest.batchCalls);
  assert.ok(batch.every(req=>!Object.hasOwn(req,'persist')));
  assert.deepEqual(batch[0].items.map(item=>item.filter?.totalRows),[2,undefined,undefined]);
  assert.deepEqual(batch[0].items.map(item=>item.mode),['append','skip','update']);
  assert.deepEqual(batch.at(-4).items.map(item=>item.mode),['append','upsert','update']);
  for (const req of batch.slice(0,-3)) {
    assert.deepEqual(req.items.map(item=>item.target.table),['orders_copy','items','messages']);
    assert.deepEqual(req.items.map(item=>item.filter?.totalRows),[2,undefined,undefined]);
  }
  assert.deepEqual(batch.at(-3).confirmTables,['items','messages','orders_copy']);
  assert.equal(batch.at(-2).reportToken,'report-3');
  assert.deepEqual(batch.at(-1).confirmTables,['orders_copy']);
  assert.equal(batch.at(-1).items,undefined);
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
  const setup=async id=>{
    await page.evaluate(()=>{transferTest.hold=false;});
    await click('跨库传输');
    await choose(id);
    await click('套用映射');
    await field('数据范围').selectOption('table');
    assert.equal(await field('写入策略').inputValue(),'append');
  };
  await setup('b');
  await page.evaluate(()=>{transferTest.selfReference=true;});
  await field('写入策略').selectOption('update');
  await click('预览传输');
  await dialog.getByText(/新增 0 · 更新 1 · 跳过 1 · 相同 0/).waitFor();
  await treeOrder.waitFor();
  assert.deepEqual(await evidence.allTextContents(),['已核对父键 1 次']);
  await dialog.getByText('"原值-1"',{exact:true}).waitFor();
  await dialog.getByText('"陈"',{exact:true}).waitFor();
  await field('确认目标表名').fill('orders_copy');
  assert.ok(await button('确认写入 1 行').isEnabled());
  await field('写入策略').selectOption('upsert');
  assert.equal(await button('确认写入 1 行').count(),0);
  await click('预览传输');
  await dialog.getByText(/新增 1 · 更新 1 · 跳过 0 · 相同 0/).waitFor();
  await treeOrder.waitFor();
  assert.deepEqual(await evidence.allTextContents(),['已核对父键 1 次']);
  assert.equal(await field('确认目标表名').inputValue(),'');
  assert.ok(await button('确认写入 2 行').isDisabled());
  await field('预览记录').selectOption('1');
  await dialog.getByText('"原值-2"',{exact:true}).waitFor();
  await assertFits();
  await field('确认目标表名').fill('orders_copy');
  await page.evaluate(()=>{transferTest.drift=true;});
  await click('确认写入 2 行');
  await dialog.getByText(/目标数据已变化，请重新预览/).waitFor();
  assert.equal(await field('确认目标表名').count(),0);
  await page.evaluate(()=>{transferTest.drift=false;transferTest.unsupported=true;});
  await click('预览传输');
  await dialog.getByText(/请升级目标连接器/).waitFor();
  await page.evaluate(()=>{transferTest.unsupported=false;transferTest.rawError=true;});
  await click('预览传输');
  await dialog.getByText(/无法完成预览/).waitFor();
  assert.doesNotMatch(await dialog.innerText(),/private-driver-payload/);
  await page.evaluate(()=>{transferTest.rawError=false;});
  for (const bad of [
    ...['mode','counts','decisions','selfReference','verifiedReferences'].map(omit=>({omit})),
    ...[{mode:'append'},{selfReference:'false'},{selfReference:1},{verifiedReferences:-1},{verifiedReferences:0.5},
      {verifiedReferences:Number.MAX_SAFE_INTEGER+1},{verifiedReferences:'private-parent-key'},
      {conversions:[]},{conversions:[{source:'name',target:'nickname',from:'TEXT',to:'int',samples:[5]}]},
      {conversions:[{source:'extra',target:'id',from:'TEXT',to:'int',samples:[1,2]}]},
      {conversions:[{source:'name',target:'nickname',from:'TEXT',to:'int',samples:[{},2]}]},
      {dependsOn:['orders_copy']},{satisfiedParents:[]},{externalParents:[]}].map(forged=>({forged})),
  ]) {
    await page.evaluate(({omit,forged})=>{transferTest.omit=omit;transferTest.forged=forged;},bad);
    await click('预览传输');
    await dialog.getByText(/预览策略、行数、外键核对结果或样本不完整/).waitFor();
    assert.doesNotMatch(await dialog.innerText(),/private-parent-key|已核对父键|先写父行/);
    assert.equal(await field('确认目标表名').count(),0);
  }
  await page.evaluate(()=>{transferTest.forged={verifiedReferences:1};});
  await field('写入策略').selectOption('skip');
  await click('预览传输');
  await dialog.getByText(/外键核对结果或样本不完整/).waitFor();
  assert.equal(await field('确认目标表名').count(),0);
  await page.evaluate(()=>{transferTest.forged=undefined;});
  await click('预览传输');
  await dialog.getByText(/跳过 2 · 相同 0/).waitFor();
  await treeOrder.waitFor();
  assert.deepEqual(await evidence.allTextContents(),['已核对父键 0 次']);
  await dialog.getByText('目标已有主键 · 跳过，不写入').waitFor();
  assert.ok(await button('复核并生成报告').isDisabled());
  await field('确认目标表名').fill('orders_copy');
  await click('复核并生成报告');
  await dialog.getByText(/复核完成，未写入/).waitFor();
  await click('返回表格');
  await setup('c');
  await page.evaluate(()=>{transferTest.selfReference=false;transferTest.same=true;});
  await field('写入策略').selectOption('update');
  await click('预览传输');
  await dialog.getByText(/相同 2/).waitFor();
  assert.equal(await treeOrder.count(),0);
  await field('确认复核目标表').check();
  await click('复核并生成报告');
  await dialog.getByText(/复核完成，未写入/).waitFor();
  await click('返回表格');
  await page.evaluate(()=>{transferTest.same=false;document.documentElement.dataset.cbTheme='light';});
  await setup('c');
  await page.clock.install();
  await page.evaluate(()=>{transferTest.forged={verifiedReferences:1};});
  await field('写入策略').selectOption('update');
  await click('预览传输');
  await field('确认向目标表写入').check();
  assert.deepEqual(await evidence.allTextContents(),['已核对父键 1 次']);
  assert.equal(await treeOrder.count(),0);
  await page.clock.fastForward(301000);
  await dialog.getByText(/预览已失效/).waitFor();
  assert.equal(await evidence.count(),0);
  assert.equal(await button('确认写入 1 行').count(),0);
  await click('预览传输');
  assert.equal(await field('确认向目标表写入').isChecked(),false);
  await field('确认向目标表写入').check();
  await click('确认写入 1 行');
  await dialog.getByText(/已写入 1 行至/).waitFor();
  const applied=await page.evaluate(()=>transferTest.calls.slice(-2));
  assert.equal(applied[0].mode,'update');
  assert.deepEqual(Object.keys(applied[1]).sort(),['action','confirmTable','requestId','token']);
  await click('返回表格');
  await setup('c');
  await page.evaluate(()=>{transferTest.batchFull=true;});
  const addParent=async()=>{
    await click('添加更多表');
    await field('新增源表').selectOption('items');
    await click('读取字段');
    await click('加入批次');
    await click('预检批次');
  };
  await addParent();
  await dialog.getByText('执行顺序',{exact:true}).waitFor();
  assert.equal(await dialog.getByText(/需先处理的批内父表|批外父表/).count(),0);
  assert.deepEqual(await satisfied.allTextContents(),['无需等待的批内父表　orders_copy','无需等待的批内父表　items']);
  assert.deepEqual(await evidence.allTextContents(),['已核对父键 2 次','已核对父键 2 次']);
  await assertFits();
  await field('确认逐表独立提交').check();
  await page.clock.fastForward(301000);
  await dialog.getByText(/预览已失效/).waitFor();
  await dialog.getByText('1. orders → orders_copy',{exact:true}).waitFor();
  await click('预检批次');
  assert.equal(await field('确认逐表独立提交').isChecked(),false);
  await field('确认逐表独立提交').check();
  await page.evaluate(()=>{transferTest.changed=true;});
  await click('确认追加 2 张表');
  await dialog.getByText('目标外键已变化，未写入任何表。',{exact:true}).waitFor();
  assert.equal(await evidence.count(),0);
  await dialog.getByText('1. orders → orders_copy',{exact:true}).waitFor();
  await page.evaluate(()=>{transferTest.changed=false;});
  await click('预检批次');
  assert.equal(await field('确认逐表独立提交').isChecked(),false);
  assert.equal(await persist.isChecked(),false);
  await field('确认逐表独立提交').check();
  await persist.check();
  assert.equal(await field('确认逐表独立提交').isChecked(),false);
  await field('确认逐表独立提交').check();
  await click('确认追加 2 张表');
  await dialog.getByText('本次各表已完成校验，写入 4 行。').waitFor();
  assert.deepEqual(await page.evaluate(()=>transferTest.batchCalls.at(-1).confirmTables),['items','orders_copy']);
  assert.equal(await page.evaluate(()=>transferTest.batchCalls.at(-1).persist),true);
  await click('关闭批次');
  await setup('c');
  await addParent();
  assert.ok(!await persist.isChecked());
  await field('确认逐表独立提交').check();
  await page.evaluate(()=>{transferTest.badReport=true;});
  await click('确认追加 2 张表');
  await dialog.getByText(/未收到完整的提交记录/).waitFor();
  assert.equal(await button('预检批次').count(),0);
  assert.equal(await button('确认追加 2 张表').count(),0);
  await click('关闭批次');
  assert.equal(await page.evaluate(()=>transferTest.listeners()),0);
  const openPaste=async options=>{
    await page.evaluate(o=>transferTest.openPaste(o),options);
    await field('目标连接').waitFor();
    for (const name of ['目标连接','目标库']) assert.ok(await field(name).isDisabled());
    assert.equal(await field('目标连接').inputValue(),'b');
    assert.equal(await field('目标库').inputValue(),'archive');
    assert.equal(await button('记住映射').count(),0);
  };
  const closePaste=async()=>{
    await click('取消');
    await dialog.waitFor({state:'detached'});
  };
  const create=button('按来源创建缺表');
  const totalCalls=()=>page.evaluate(()=>transferTest.calls.length+transferTest.batchCalls.length);
  const callsBefore=await totalCalls();
  await openPaste({});
  assert.ok(await field('目标 Schema').evaluate(n=>document.activeElement===n));
  assert.equal(await field('目标 Schema').inputValue(),'');
  assert.ok(await field('目标表').isDisabled());
  assert.ok(await create.isDisabled());
  for (const schema of ['views','duplicate','ambiguous']) {
    await field('目标 Schema').selectOption(schema);
    assert.equal(await field('目标表').inputValue(),'');
    assert.equal(await field('目标表').locator('option[value="orders"]').count(),0);
    assert.equal(await field('目标表').locator('option[value="orders_copy"]').count(),1);
    await dialog.getByText(/同名对象.*换名/).waitFor();
    assert.ok(await create.isEnabled());
  }
  await field('目标 Schema').selectOption('empty');
  assert.ok(await field('目标表').isDisabled());
  await dialog.getByText(/没有可用表/).waitFor();
  assert.deepEqual(await page.evaluate(()=>transferTest.reads),[]);
  await assertFits();
  await create.click();
  assert.deepEqual(await page.evaluate(()=>transferTest.created),
    [{connectionId:'b',database:'archive',schema:'empty',table:'orders'}]);
  await field('目标 Schema').selectOption('public');
  assert.equal(await field('目标表').inputValue(),'orders');
  await field('nickname 的目标字段').waitFor();
  assert.equal(await create.count(),0);
  assert.equal(await button('记住映射').count(),0);
  assert.ok(await button('预览传输').isEnabled());
  await field('目标表').selectOption('orders_copy');
  await field('nickname 的目标字段').waitFor();
  assert.equal((await page.evaluate(()=>transferTest.reads.at(-1))).table,'orders_copy');
  await page.evaluate(()=>transferTest.expirePaste());
  await dialog.getByText(/请重新复制/).waitFor();
  assert.ok(await button('预览传输').isDisabled());
  assert.ok(await button('添加更多表').isDisabled());
  await closePaste();
  await openPaste({schema:'public',table:'orders',stale:true});
  assert.ok(await field('目标 Schema').isDisabled());
  assert.ok(await button('预览传输').isDisabled());
  assert.deepEqual(await page.evaluate(()=>transferTest.reads),[]);
  await closePaste();
  await openPaste({schema:'empty',stale:true});
  assert.ok(await create.isDisabled());
  await closePaste();
  await openPaste({partial:true});
  await dialog.getByText(/未完整载入/).waitFor();
  assert.ok(await create.isDisabled());
  assert.ok(await field('目标 Schema').isDisabled());
  await closePaste();
  await openPaste({schema:'partial',table:'orders'});
  await dialog.getByText(/目录不完整/).waitFor();
  assert.ok(await create.isDisabled());
  assert.equal(await field('目标表').inputValue(),'');
  assert.deepEqual(await page.evaluate(()=>transferTest.reads),[]);
  await closePaste();
  await page.evaluate(()=>{document.documentElement.dataset.cbTheme='dark';});
  await openPaste({schema:'views',table:'orders',create:false});
  assert.ok(await field('目标 Schema').isDisabled());
  assert.equal(await field('目标表').inputValue(),'');
  assert.equal(await create.count(),0);
  assert.deepEqual(await page.evaluate(()=>transferTest.reads),[]);
  await field('目标表').selectOption('orders_copy');
  await field('nickname 的目标字段').waitFor();
  await assertFits();
  assert.equal(await totalCalls(),callsBefore);
  await click('预览传输');
  await field('确认目标表名').fill('orders_copy');
  assert.deepEqual(await page.evaluate(()=>transferTest.calls.at(-1).target),
    {connectionId:'b',database:'archive',schema:'views',table:'orders_copy'});
  assert.ok(await button('确认追加 2 行').isEnabled());
  await page.evaluate(()=>transferTest.expirePaste());
  await dialog.getByText(/请重新复制/).waitFor();
  assert.ok(await button('确认追加 2 行').isDisabled());
  await closePaste();
  await openPaste({schema:'public',table:'orders_copy'});
  await field('nickname 的目标字段').waitFor();
  assert.equal(await field('目标表').inputValue(),'orders_copy');
  await click('添加更多表');
  await page.evaluate(()=>transferTest.expirePaste());
  await dialog.getByText(/连接或表已变化/).waitFor();
  assert.ok(await button('预检批次').isDisabled());
  await click('关闭批次');
  assert.equal(await totalCalls(),callsBefore+1);
  await openPaste({schema:'public',table:'orders',create:false});
  await field('nickname 的目标字段').waitFor();
  await click('预览传输');
  await field('确认目标表名').fill('orders');
  await click('确认追加 2 行');
  await dialog.getByText(/已追加 2 行至/).waitFor();
  await click('返回对象树');
  await dialog.waitFor({state:'detached'});
  assert.equal(await totalCalls(),callsBefore+3);
  // Fresh renderer and sessions. No old tab, report or preflight token survives.
  await page.evaluate(()=>transferTest.openHistory());
  await click('恢复多表传输');
  const openRecord=button('核对未执行表');
  const reloadRecords=()=>click('刷新记录');
  const preflight=button('重新预检 1 张未执行表');
  const finishBatch=async()=>{await click('关闭批次');await openRecord.waitFor();};
  const record=dialog.getByRole('region',{name:'传输记录 1'});
  const calls=()=>page.evaluate(()=>transferTest.batchCalls);
  await record.getByText(/请先连接来源和目标库/).waitFor();
  assert.ok(await openRecord.isDisabled());
  assert.deepEqual(await record.getByRole('table').locator('tbody tr td:last-child').allTextContents(),
    ['已提交','失败','提交结果未知','已停止','未执行']);
  await assertFits();
  await page.evaluate(()=>transferTest.connection('readOnly'));
  await record.getByText(/目标连接只读/).waitFor();
  assert.ok(await openRecord.isDisabled());
  await page.evaluate(()=>{transferTest.connection('prod');transferTest.receipt.active=true;});
  await reloadRecords();
  await record.getByText(/正在执行/).waitFor();
  assert.ok(await openRecord.isDisabled() && await button('移除记录').isDisabled());
  await page.evaluate(()=>{transferTest.receipt.active=false;transferTest.wrongRevision=true;});
  await reloadRecords();
  await openRecord.click();
  await dialog.getByRole('alert').filter({hasText:'无法核对续做记录'}).waitFor();
  assert.deepEqual(await page.evaluate(()=>transferTest.reads),[]);
  await page.evaluate(()=>{transferTest.wrongRevision=false;transferTest.holdOpen=true;});
  await openRecord.click();
  await page.waitForFunction(()=>!!transferTest.finishOpen);
  await page.evaluate(()=>{transferTest.reconnect();transferTest.holdOpen=false;transferTest.finishOpen();});
  await dialog.getByRole('alert').filter({hasText:'无法核对续做记录'}).waitFor();
  assert.deepEqual(await page.evaluate(()=>transferTest.reads),[]);
  await page.evaluate(()=>{transferTest.reorderFields=true;});
  await openRecord.click();
  await dialog.getByRole('alert').filter({hasText:'无法核对续做记录'}).waitFor();
  assert.equal((await calls()).length,0);
  await page.evaluate(()=>{transferTest.reorderFields=false;transferTest.reads=[];});
  await openRecord.click();
  await preflight.waitFor();
  assert.deepEqual(await page.evaluate(()=>transferTest.reads.map(({id,table})=>[id,table])),[['a','orders'],['b','orders_copy']]);
  const recoveryRef={id:'local-record',revision:'original'};
  assert.deepEqual(await page.evaluate(()=>transferTest.recordCalls.at(-1)),{...recoveryRef,action:'open'});
  assert.equal(await button('加入批次').count(),0);
  assert.equal(await button('移除').count(),0);
  assert.equal(await persist.count(),0);
  assert.ok(await field('第 1 张表写入策略').isDisabled());
  await assertFits();
  await preflight.click();
  const approve=field('确认第 1 张目标表名');
  await approve.fill('orders_copy');
  assert.ok(await button('确认追加 1 张表').isEnabled());
  await page.clock.fastForward(301000);
  await dialog.getByText(/预览已失效/).waitFor();
  await preflight.click();
  assert.equal(await approve.inputValue(),'');
  assert.ok(await button('确认追加 1 张表').isDisabled());
  await click('返回核对');
  await preflight.click();
  await approve.fill('orders_copy');
  await page.evaluate(()=>transferTest.reconnect());
  await dialog.getByText(/连接或表已变化/).waitFor();
  assert.ok(await button('确认追加 1 张表').isDisabled());
  await finishBatch();
  assert.equal((await calls()).length,3);
  for (const request of await calls()) assert.deepEqual(request,{...recoveryRef,action:'resume',requestId:request.requestId});
  await openRecord.click();
  await preflight.click();
  assert.equal(await approve.inputValue(),'');
  await approve.fill('orders_copy');
  await click('确认追加 1 张表');
  await dialog.getByText(/续做记录已加密保存/).waitFor();
  const write=(await calls()).at(-1);
  assert.deepEqual(write,{action:'apply',requestId:write.requestId,token:'batch-1',confirmTables:['orders_copy']});
  await finishBatch();
  await record.getByText(/没有可续做的表/).waitFor();
  assert.ok(await openRecord.isDisabled());
  await click('移除记录');
  await click('取消移除');
  assert.equal((await page.evaluate(()=>transferTest.recordCalls)).filter(req=>req.action==='remove').length,0);
  await click('移除记录');
  await click('确认移除记录');
  await dialog.getByText('暂无续做记录。').waitFor();
  assert.deepEqual(await page.evaluate(()=>transferTest.recordCalls.at(-1)),{action:'remove',id:'local-record',revision:'after-write'});
  await page.evaluate(()=>{transferTest.failRecovery=true;});
  await reloadRecords();
  await dialog.getByRole('alert').filter({hasText:'未能读取续做记录'}).waitFor();
  assert.doesNotMatch(await dialog.innerText(),/private-recovery-data/);
  await click('返回历史');
  await dialog.waitFor({state:'detached'});
  assert.deepEqual(errors,[]);
  console.log('PASS transfer strategies, dependencies, filtered retry, recovery across sessions, expiration, confirmation, cancellation, paste targets and narrow layout');
} finally {
  await browser.close();
}

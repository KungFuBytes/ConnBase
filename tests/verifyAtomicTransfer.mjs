// Run the actual batch dialog against a deterministic IPC double. No external connection or write.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { build } from 'esbuild';
import { build as buildCss } from 'vite';

const bundle=await build({
  stdin:{loader:'tsx',resolveDir:process.cwd(),contents:`
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { TransferBatchDialog } from './src/renderer/components/workbench/TransferBatchDialog';
    import { useAppStore } from './src/renderer/store/useAppStore';
    const root=createRoot(document.getElementById('root'));
    const handlers=new Set();
    const log=window.test={version:0};
    const names=['teams','staff'];
    const cols=['id','ref'].map((name,i)=>({name,type:'INT',primaryKey:!i,nullable:!!i}));
    useAppStore.setState({tabs:[],refreshSchema:async()=>{}});
    log.open=({deployment,filtered,production,recovery}={})=>{
      Object.assign(log,{calls:[],fault:'',written:0,saved:'',canceled:[]});
      const initial=names.map((name,i)=>({
        item:{source:{connectionId:'a',database:'demo',table:'src_'+name},
          target:{connectionId:'b',database:'shop',table:name},mode:'append',
          mapping:cols.map(c=>({source:c.name,target:c.name})),
          ...(filtered&&!i?{filter:{whereClause:'id > 0',totalRows:2}}:{})},
        columns:cols,targets:cols,
      }));
      root.render(<TransferBatchDialog key={++log.version} initial={initial} production={production}
        recovery={recovery?{id:'recovery',revision:'1'}:undefined}
        deployment={deployment?{reportToken:'receipt',onApplied:()=>{log.written++;}}:undefined}
        sourcePath="来源 / demo" targetPath={'目标 / '+ '长'.repeat(180)}
        stale={false} onClose={()=>root.render(null)}/>);
    };
    window.nexusApi={io:{
      onProgress:fn=>{handlers.add(fn);return ()=>handlers.delete(fn);},
      cancelJob:async id=>{log.canceled.push(id);log.finish?.();},
      exportTransferReport:async token=>{log.saved=token;return true;},
      transferBatch:async req=>{
        log.calls.push(req);
        if(req.action!=='apply'){
          log.tables=req.items.map((item,i)=>{
            const mode=item.mode;
            const sample=[{id:1,ref:i?1:null},{id:2,ref:i?2:1}];
            const counts={insert:0,update:0,skip:0,unchanged:0};
            const decisions=sample.map((row,j)=>{
              const action=mode==='update'?'update':mode==='skip'&&j?'skip':mode==='upsert'&&j?'update':'insert';
              counts[action]++;
              return {action,before:action==='insert'?null:{id:row.id,ref:9}};
            });
            return {sourceTable:item.source.table,targetTable:item.target.table,
              total:2,selfReference:false,verifiedReferences:1,mode,counts,sample,decisions,
              dependsOn:[names[1-i]],satisfiedParents:[],externalParents:[]};
          });
          const tables=structuredClone(log.tables);
          const atomic={segments:4,first:[0,1,0,1].map(i=>({table:names[i],rows:1}))};
          if(log.fault==='reorder')tables.reverse();
          if(log.fault==='badTable')atomic.first[0].table='private-name';
          if(log.fault==='missing')atomic.first.pop();
          if(log.fault==='incomplete')atomic.first[0].rows=2;
          if(log.fault==='badParent')tables[0].dependsOn=['private-parent'];
          if(log.fault==='legacy')tables[0].dependsOn=[];
          if(log.fault==='truncated'){
            for (const table of tables) {
              table.total=5;table.counts.insert=5;
              table.sample=Array.from({length:5},(_,i)=>({id:i+1,ref:null}));
              table.decisions=table.sample.map(()=>({action:'insert',before:null}));
            }
            atomic.segments=10;atomic.first.push(...atomic.first);
          }
          return {kind:'preview',preview:{token:'proof',tables,...(log.fault==='legacy'?{}:{atomic})}};
        }
        if(log.fault==='declined')return {kind:'error',beforeWrite:true,message:'已取消生产确认，未写入任何表。'};
        if(log.fault==='write'||log.fault==='commit'){
          handlers.forEach(fn=>fn({requestId:req.requestId,phase:log.fault,tableIndex:1,rows:1,total:2}));
          await new Promise(r=>{log.finish=r;});
        }
        const checks=log.tables.map((p,i)=>{
          const expectedRows=p.counts.insert+p.counts.update;
          const status=log.fault==='mixed'&&i?'failed':log.fault==='write'?'stopped':
            ['unknown','failed'].includes(log.fault)?log.fault:'committed';
          return {sourceTable:p.sourceTable,targetTable:p.targetTable,mode:p.mode,counts:p.counts,
            status,scope:log.calls[0].items[i].filter?'matching':'table',expectedRows,
            verifiedRows:status==='committed'?expectedRows:null};
        });
        return {kind:'report',report:{...(log.fault==='downgrade'?{}:{atomic:true}),
          reportToken:'receipt-atomic',completedAt:new Date().toISOString(),checks}};
      }
    }};
  `},bundle:true,write:false,outdir:'test-output',define:{'process.env.NODE_ENV':'"development"'},
});
const styles=await buildCss({logLevel:'error',build:{write:false,rollupOptions:{input:'src/renderer/index.css'}}});
const browser=await chromium.launch();
try {
  const page=await browser.newPage({viewport:{width:430,height:570}});
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.setDefaultTimeout(3500);
  await page.route('http://localhost/',r=>r.fulfill({contentType:'text/html',body:'<!doctype html><html lang="zh-CN"><body><div id="root"></div></body></html>'}));
  await page.goto('http://localhost/');
  await page.addStyleTag({content:styles.output.find(x=>x.fileName.endsWith('css')).source});
  await page.addScriptTag({content:bundle.outputFiles.find(x=>x.path.endsWith('.js')).text});
  const dialog=page.getByRole('dialog');
  const field=name=>dialog.getByLabel(name,{exact:true});
  const button=name=>dialog.getByRole('button',{name,exact:true});
  const has=async re=>dialog.getByText(re).first().waitFor();
  const fits=async()=>assert.ok(await dialog.evaluate(node=>[node,node.querySelector('.cbui-dialog-body')]
    .every(n=>n.scrollWidth<=n.clientWidth)));
  const open=async options=>{await page.evaluate(o=>test.open(o),options);await dialog.waitFor();};
  const fault=async value=>page.evaluate(v=>{test.fault=v;},value);
  const calls=()=>page.evaluate(()=>test.calls);
  const atomic=field('整批事务'),persist=field('在本机加密保存续做记录'),approve=field('确认整批提交');
  const preview=button('预检批次'),commit=button('确认整批提交 2 张表');
  const first=field('确认第 1 张目标表名'),last=field('确认第 2 张目标表名');
  const confirm=async()=>{
    await first.fill('teams');
    await last.fill('other');
    await approve.check();
    assert.ok(await commit.isDisabled());
    await last.fill('staff');
    assert.ok(await commit.isEnabled());
  };
  await open();
  assert.equal(await atomic.isChecked(),false);
  await persist.check();
  await atomic.focus();
  await page.keyboard.press('Space');
  assert.ok(await atomic.isChecked());
  assert.equal(await persist.count(),0);
  await atomic.uncheck();
  assert.equal(await persist.isChecked(),false);
  await atomic.check();
  for (const bad of ['legacy','missing','incomplete','badParent','badTable','reorder']) {
    await fault(bad);await preview.click();
    await has(/预检表清单/);
    assert.equal(await first.count(),0);
    assert.doesNotMatch(await dialog.innerText(),/private-/);
  }
  await fault('truncated');await preview.click();
  await has(/前 8 段/);
  await fits();
  await button('调整批次').click();
  await fault('');await preview.click();
  await has(/teams.*staff.*teams.*staff/);
  assert.doesNotMatch(await dialog.innerText(),/需先处理的批内父表|各表独立|逐表独立提交/);
  assert.ok(await commit.isDisabled());
  await first.fill('teams');
  await last.fill('staff');
  assert.ok(await commit.isDisabled());
  await approve.check();
  await field('第 1 张表写入策略').selectOption('update');
  assert.equal(await commit.count(),0);
  await field('第 2 张表写入策略').selectOption('skip');
  await preview.click();
  assert.ok(!(await approve.isChecked()));
  assert.equal(await first.inputValue(),'');
  await confirm();await fits();await commit.click();
  await has(/整批已提交/);
  await button('导出校验记录').click();
  assert.equal(await page.evaluate(()=>test.saved),'receipt-atomic');
  assert.ok((await calls()).every(c=>c.atomic===true&&!Object.hasOwn(c,'persist')));
  assert.deepEqual((await calls()).at(-1).confirmTables,['teams','staff']);
  await fits();
  await page.evaluate(()=>document.documentElement.setAttribute('data-cb-theme','dark'));
  await open({production:true,filtered:true});
  await atomic.check();
  await field('第 2 张表写入策略').selectOption('upsert');
  await preview.click();
  await has(/逐表.*确认/);
  await confirm();
  await fault('declined');await commit.click();
  await has(/已取消生产确认/);
  assert.equal(await commit.count(),0);
  assert.ok(await atomic.isChecked());
  assert.equal((await calls())[0].items[0].filter.totalRows,2);
  await preview.click();
  assert.equal(await first.inputValue(),'');
  assert.ok(!(await approve.isChecked()));
  await confirm();
  await fault('write');await commit.click();
  await has(/写入/);
  await button('停止批次').click();
  await has(/整批未提交/);
  assert.deepEqual(await page.evaluate(()=>test.canceled),[(await calls()).at(-1).requestId]);
  for (const state of ['failed','unknown','mixed','downgrade']) {
    await open();
    await atomic.check();await preview.click();await confirm();await fault(state);await commit.click();
    if(state==='failed')await has(/整批未提交/);
    else if(state==='unknown')await has(/整批提交结果未知/);
    else await has(/未收到完整的提交记录/);
    assert.equal(await dialog.getByText(/整批事务至少需要两张表/).count(),0);
    assert.equal(await commit.count(),0);
    assert.equal(await preview.count(),0);
    assert.equal(await dialog.getByRole('button',{name:/重新预检/}).count(),0);
  }
  await open({deployment:true});
  await atomic.check();
  await field('传输目标表 staff').uncheck();
  await has(/整批事务至少需要两张表/);
  assert.ok(await preview.isDisabled());
  assert.ok(await atomic.isChecked());
  await field('传输目标表 staff').check();
  await preview.click();
  assert.equal((await calls())[0].action,'preview-created');
  await confirm();
  await fault('commit');await commit.click();
  await has(/正在提交整批事务/);
  assert.equal(await button('停止批次').count(),0);
  await page.evaluate(()=>test.finish());
  await has(/整批已提交/);
  assert.equal(await dialog.getByText(/整批事务至少需要两张表/).count(),0);
  assert.equal(await page.evaluate(()=>test.written),1);
  await fits();
  await open({recovery:true});
  assert.equal(await atomic.count(),0);
  assert.deepEqual(errors,[]);
  console.log('PASS atomic transfer, interleaving, stale & malformed evidence, production approval, cancellation, rollback, mixed strategies, recovery exclusion and narrow themes');
} finally {await browser.close();}

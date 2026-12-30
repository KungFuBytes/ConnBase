// Offline Chromium. Only the Electron bridge is simulated.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { build } from 'vite';

const entry = resolve('tests/replaceTableHarness.tsx');
const { output } = await build({
  logLevel: 'error', build: { write: false, rollupOptions: { input: entry } },
  plugins: [{
    name: 'replace-table-harness', resolveId: id => id === entry ? id : undefined,
    load: id => id !== entry ? undefined : `
      import { createRoot } from 'react-dom/client';
      import '../src/renderer/index.css';
      import { TransferDialog } from '../plugins/workbenches/data/src/renderer/components/workbench/TransferDialog';
      import { useAppStore } from '../src/renderer/store/useAppStore';
      const source = { connectionId:'a', database:'shop', table:'orders' };
      const target = { connectionId:'b', database:'sales', table:'archive' };
      const cols = names => names.map((name,i) => ({ name, type:'TEXT', primaryKey:i===0, nullable:i>0, defaultValue:null }));
      const headers = ['id','name','note'];
      const root = createRoot(document.getElementById('root'));
      const close = () => root.render(null);
      const listeners=new Set();
      const log=window.test={source,target,calls:[],refresh:[],stops:[],listeners:()=>listeners.size};
      const current=()=>useAppStore.getState();
      log.dirty=side=>useAppStore.setState({tabs:side?[{...log[side],kind:'sql-table',dirty:true}]:[]});
      log.reconnect=()=>useAppStore.setState({statuses:{...current().statuses,b:{status:'connected'}}});
      let seq=0, token;
      log.show=({production=false,matching=false}={})=>{
        log.scenario='';
        log.before=27; log.after=29;
        useAppStore.setState({
          connections:[{id:'a',type:'mysql',updatedAt:'r',name:'来源',env:'dev',readOnly:true},
            {id:'b',type:'sqlite',updatedAt:'s',name:'归档库',env:production?'prod':'dev'}],
          statuses:{a:{status:'connected'},b:{status:'connected'}},tabs:[],
          sqlTrees:{b:{databases:[{name:target.database,tables:[{name:target.table,type:'table'}]}]}},
          refreshSchema:async id=>{ log.refresh.push(id); },
        });
        root.render(<TransferDialog key={++seq} source={source} revision="r" columns={cols(['id','name','note','extra'])}
          matching={matching?{whereClause:'id > 5',totalRows:4}:undefined} paste={{target,stale:false}} onClose={close}/>);
      };
      window.nexusApi={
        sql:{getTableStructure:async()=>({...target,columns:cols(headers)})},
        io:{
          onProgress:fn=>{listeners.add(fn);return ()=>listeners.delete(fn);},
          cancelJob:async id=>{log.stops.push(id);log.resolve?.({kind:'error',message:'操作已取消，请重新预览。'});},
          replaceTable:async req=>{
            log.calls.push(req);
            const {scenario,before,after}=log;
            if(scenario===req.action+'-held'){
              listeners.forEach(fn=>fn({requestId:req.requestId,phase:req.action==='apply'?'write':'preview',rows:2}));
              listeners.forEach(fn=>fn({requestId:'other',phase:'commit',rows:998}));
              log.commit=()=>listeners.forEach(fn=>fn({requestId:req.requestId,phase:'commit',rows:2}));
              return await new Promise(done=>{log.resolve=done;});
            }
            if(req.action==='preview'){
              token='p-'+log.calls.length;
              const out={kind:'preview',token,before,after,keys:['id'],fields:headers};
              if(scenario==='bad-count')out.before=-1;
              if(scenario==='no-source')out.after=0;
              if(scenario==='bad-fields')out.fields=['id','note','name'];
              if(scenario==='bad-keys')out.keys=['name'];
              if(scenario==='bad-conversion')out.conversions=[{source:'extra',target:'name',from:'text',to:'int'}];
              if(scenario==='no-token')out.token='';
              return out;
            }
            if(req.token!==token)throw Error('unexpected-token');
            if(req.action==='page'){
              const {side,offset}=req;
              const length=Math.min(25,log[side]-offset);
              const rows=Array.from({length},(_,i)=>({id:offset+i+1,name:side+'-'+(offset+i+1),note:i?null:'长'.repeat(300)+'末尾'}));
              const out={kind:'page',rows,side,offset};
              if(scenario==='bad-side')out.side=side==='before'?'after':'before';
              if(scenario==='bad-offset')out.offset=1;
              if(scenario==='missing-cell')delete rows[0].id;
              if(scenario==='empty-key')rows[0].id=null;
              if(scenario==='duplicate-key')rows[1].id='1';
              if(scenario==='unsafe-number')rows[0].id=Number.MAX_SAFE_INTEGER+1;
              if(scenario==='bad-value')rows[0].note={fake:true};
              if(scenario==='extra-cell')rows[0].secret='sensitive-cell';
              if(scenario==='short-page')rows.pop();
              // A read may finish successfully after a cancellation request.
              if(scenario==='late-page')await new Promise(resolve=>{log.resolve=resolve;});
              return out;
            }
            if(req.action==='apply'){
              if(scenario==='canceled')return {kind:'error',message:'生产操作已取消。'};
              if(scenario==='failed')return {kind:'error',message:'目标记录已变化。'};
              if(scenario==='unknown')return {kind:'error',unknown:true,message:'请回查。'};
              if(scenario==='transport')throw Error('private-host-error');
              return {kind:'done',deleted:scenario==='mismatch'?before+1:before,inserted:after};
            }
            throw Error('unexpected request');
          },
        },
      };
    `,
  }],
});

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ offline: true, viewport: { width: 990, height: 710 } });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('http://localhost/', route => route.fulfill({
    contentType:'text/html',body:'<!doctype html><html lang="zh-CN"><body><div id="root"></div></body></html>',
  }));
  await page.goto('http://localhost/');
  await page.addStyleTag({ content: output.find(f=>f.fileName.endsWith('.css')).source });
  await page.addScriptTag({ type:'module', content:output.find(f=>f.isEntry).code });
  await page.waitForFunction(()=>!!window.test);
  const button = name => page.getByRole('button',{name,exact:true});
  const click = name => button(name).click();
  const field = name => page.getByLabel(name,{exact:true});
  const dialog = page.getByRole('dialog',{name:'覆盖整表',exact:true});
  const entryButton = button('覆盖整表…');
  const table = dialog.getByRole('table',{name:'覆盖数据'});
  const confirm = button('确认覆盖整表');
  const target = field('输入目标表全名'), count = field('输入目标原行数');
  const scenario = name=>page.evaluate(name=>{test.scenario=name;},name);
  const calls = ()=>page.evaluate(()=>test.calls);
  const fills = async (rows='27')=>{await target.fill('archive');await count.fill(rows);};
  const fits = async()=>assert.ok(await dialog.evaluate(el=>[el,el.querySelector('.cbui-dialog-body')].every(n=>n.scrollWidth<=n.clientWidth)));
  const show = async options=>{
    await page.evaluate(options=>test.show(options),options);
    await field('extra 的目标字段').selectOption({label:'跳过字段'});
  };
  const open = async options=>{await show(options);await entryButton.click();await dialog.waitFor();};
  const preview = async()=>{await click('预览整表覆盖');await table.waitFor();};
  const close = async()=>{await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});};
  const terminal = async()=>{
    assert.equal(await confirm.count(),0);
    assert.equal(await button('预览整表覆盖').count(),0);
    assert.equal(await button('返回传输').count(),0);
    await close();
  };

  await show({matching:true});
  assert.equal(await entryButton.count(),0);
  await field('数据范围').selectOption('table');
  await field('note 的目标字段').selectOption({label:'跳过字段'});
  assert.ok(await entryButton.isDisabled());
  await field('note 的目标字段').selectOption('note');
  for (const side of ['source','target']) {
    await page.evaluate(side=>test.dirty(side),side);
    assert.ok(await entryButton.isDisabled());
  }
  await page.evaluate(()=>test.dirty());
  await entryButton.click();
  await dialog.waitFor();
  assert.match(await dialog.innerText(),/删除.*全部/);
  assert.equal((await calls()).length,0);
  await click('返回传输');
  await entryButton.click();
  for(const bad of ['bad-count','bad-fields','bad-keys','bad-conversion','no-source','no-token','bad-side','bad-offset',
    'missing-cell','empty-key','duplicate-key','unsafe-number','extra-cell','short-page','bad-value']) {
    await scenario(bad);
    await click('预览整表覆盖');
    await dialog.getByText(/预览.*不符/).waitFor();
    assert.equal(await confirm.count(),0);
    assert.doesNotMatch(await dialog.innerText(),/sensitive-cell/);
  }
  await page.clock.install();
  await scenario('');
  await preview();
  const req=(await calls()).at(-2);
  assert.deepEqual(req,{action:'preview',requestId:req.requestId,...await page.evaluate(()=>({source:test.source,target:test.target})),
    mapping:['id','name','note','extra'].map(name=>({source:name,target:name==='extra'?null:name}))});
  assert.deepEqual(await table.locator('th').allTextContents(),['id','name','note']);
  assert.equal(await table.locator('tbody tr').count(),25);
  assert.match(await table.innerText(),/before-1/);
  assert.ok((await table.textContent()).includes('长'.repeat(300)+'末尾'));
  assert.match(await dialog.innerText(),/删除 27 行.*写入 29 行/);
  await click('下一页');
  await table.getByText('"before-27"',{exact:true}).waitFor();
  assert.equal(await table.locator('tbody tr').count(),2);
  assert.ok(await button('下一页').isDisabled());
  await click('上一页');
  await click('拟写记录');
  await table.getByText('"after-1"',{exact:true}).waitFor();
  await click('下一页');
  await table.getByText('"after-29"',{exact:true}).waitFor();
  assert.equal(await table.locator('tbody tr').count(),4);
  await page.setViewportSize({width:390,height:500});
  await page.evaluate(()=>{document.documentElement.dataset.cbTheme='dark';});
  await fits();
  await click('目标原记录');
  await table.getByText('"before-1"',{exact:true}).waitFor();
  await fills('027');
  assert.ok(await confirm.isDisabled());
  await count.fill('27');
  assert.ok(await confirm.isEnabled());
  await target.fill('archive ');
  assert.ok(await confirm.isDisabled());
  await fills();
  await click('重新预览');
  await table.waitFor();
  assert.equal(await target.inputValue(),'');
  assert.equal(await count.inputValue(),'');
  await fills();
  await scenario('late-page');
  await click('下一页');
  await click('停止覆盖');
  await dialog.getByText(/取消/).waitFor();
  assert.equal(await confirm.count(),0);
  await scenario('');
  await preview();
  await fills();
  await scenario('late-page');
  await click('下一页');
  await button('停止覆盖').waitFor();
  await page.clock.fastForward(301000);
  await dialog.getByText(/预览已失效/).waitFor();
  assert.equal(await confirm.count(),0);
  await scenario('');
  await preview();
  assert.equal(await target.inputValue(),'');
  assert.equal(await count.inputValue(),'');
  await fills();
  await scenario('failed');
  await confirm.click();
  await dialog.getByText(/目标记录已变化/).waitFor();
  assert.equal(await confirm.count(),0);
  await scenario('preview-held');
  await click('预览整表覆盖');
  await click('停止覆盖');
  await dialog.getByText(/取消/).waitFor();
  assert.equal((await page.evaluate(()=>test.stops)).at(-1),(await calls()).at(-1).requestId);
  await scenario('');
  await preview();
  await fills();
  await page.evaluate(()=>test.dirty('target'));
  await dialog.getByText(/未提交编辑/).waitFor();
  assert.equal(await confirm.count(),0);
  await page.evaluate(()=>test.dirty());
  await preview();
  await fills();
  await page.evaluate(()=>test.reconnect());
  await dialog.getByText(/连接.*变化/).waitFor();
  assert.equal(await confirm.count(),0);
  await close();

  await open({production:true});
  await preview();
  assert.match(await dialog.innerText(),/生产环境/);
  await fills();
  await scenario('canceled');
  await confirm.click();
  await dialog.getByText(/生产操作已取消/).waitFor();
  assert.equal(await confirm.count(),0);
  await scenario('');
  await preview();
  assert.equal(await count.inputValue(),'');
  await fills();
  await scenario('apply-held');
  await confirm.click();
  await page.evaluate(()=>test.dirty('source'));
  await dialog.getByText(/未提交编辑/).waitFor();
  await button('预览整表覆盖').waitFor();
  assert.equal((await page.evaluate(()=>test.stops)).at(-1),(await calls()).at(-1).requestId);
  await page.evaluate(()=>test.dirty());
  await scenario('');
  await preview();
  await fills();
  await scenario('apply-held');
  await confirm.click();
  await page.waitForFunction(()=>test.calls.at(-1)?.action==='apply' && test.scenario==='apply-held' && !!test.commit);
  await page.evaluate(()=>test.commit());
  await dialog.getByText(/正在提交/).waitFor();
  assert.ok(await button('停止覆盖').isDisabled());
  await page.keyboard.press('Escape');
  assert.ok(await dialog.isVisible());
  await page.evaluate(()=>test.resolve({kind:'done',deleted:27,inserted:29}));
  await dialog.getByText('已覆盖整表，删除 27 行，写入 29 行。').waitFor();
  assert.deepEqual(await page.evaluate(()=>test.refresh),['b']);
  const apply=(await calls()).at(-1);
  assert.deepEqual(apply,{action:'apply',requestId:apply.requestId,token:apply.token,confirmTable:'archive',confirmRows:27});
  await terminal();

  for (const name of ['unknown','mismatch','transport']) {
    await open();
    await page.evaluate(()=>{test.before=0;});
    await preview();
    await table.getByText('"after-1"',{exact:true}).waitFor();
    await click('目标原记录');
    await dialog.getByText(/目标表没有记录/).waitFor();
    await fills('0');
    await scenario(name);
    await confirm.click();
    await dialog.getByText(/结果未知/).waitFor();
    assert.doesNotMatch(await dialog.innerText(),/private-host-error/);
    await terminal();
  }
  assert.equal(await page.evaluate(()=>test.listeners()),0);
  assert.deepEqual(errors,[]);
  console.log('PASS — whole-table replacement, full before/after paging, confirmation, expiry, stale sessions, cancellation and unknown outcomes');
} finally {await browser.close();}

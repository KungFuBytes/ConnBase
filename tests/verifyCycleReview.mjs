// Real deployment and transfer dialogs. The simulated host supplies plans and receipts only.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { build } from 'esbuild';
import { build as buildCss } from 'vite';

const bundle=await build({
  stdin:{loader:'tsx',resolveDir:process.cwd(),contents:`
    import React from 'react';
    import {createRoot} from 'react-dom/client';
    import {SchemaDeploymentDialog} from './src/renderer/components/workbench/SchemaDeploymentDialog';
    import {useAppStore} from './src/renderer/store/useAppStore';
    const root=createRoot(document.getElementById('root'));
    const log=window.test={version:0};
    const names=['teams','staff','stores','details','existing'];
    let sourceTables,targetTables,tree;
    function Shell() {
      const tables=useAppStore(s=>s.sqlTrees.b);
      return <SchemaDeploymentDialog mode="create" source={sourceTables[0]} target={{...targetTables[0],table:'teams'}}
        sourceTables={sourceTables} targetTables={targetTables} close={()=>root.render(null)} invalidate={()=>{}}/>;
    }
    log.open=(engine,fault='',prod=false)=>{
      Object.assign(log,{engine,fault,prod,applies:[],transfer:[],plan:null});
      const list=(id,tables)=>tables.map(table=>({connectionId:id,database:id,table,
        ...(engine==='postgresql'?{schema:'public'}:{})}));
      sourceTables=list('a',names);
      targetTables=list('b',['regions']);
      tree=(name,rows)=>{
        const objects={tables:rows.map(t=>({name:t.table,type:'table'})),views:[]};
        return {databases:[{name,...(engine==='postgresql'?{schemas:[{name:'public',...objects}]}:objects)}]};
      };
      useAppStore.setState({
        connections:['a','b'].map(id=>({id,name:id,type:engine,env:id==='b'&&prod?'prod':'dev',updatedAt:'1'})),
        statuses:{a:{status:'connected'},b:{status:'connected'}},sqlTrees:{a:tree('a',sourceTables),b:tree('b',targetTables)},
        tabs:[],loadingSchemas:{},refreshSchema:async()=>useAppStore.setState(s=>({sqlTrees:{...s.sqlTrees,b:tree('b',targetTables)}})),
      });
      root.render(<Shell key={++log.version}/>);
    };
    window.nexusApi={io:{
      onProgress:()=>()=>{},
      transferBatch:async req=>{log.transfer.push(req);return {kind:'error',message:'已记录传输范围'};},
    },sql:{
      getTableStructure:async(id,database,table,schema)=>({database,table,schema,indexes:[],foreignKeys:[],
        columns:['id','ref'].map((name,i)=>({name,type:'INTEGER',primaryKey:!i,nullable:!!i,defaultValue:null}))}),
      schemaDeployment:async req=>{
        const {fault,engine}=log;
        if(req.action==='preview'){
          if(req.pairs.length<2)return {kind:'error',message:'请选择另一张表。'};
          const graph=req.pairs.length>2;
          const all=req.pairs.map(({mode,source,target})=>{
            const name=target.table;
            if(mode==='reference')return {mode,sourceTable:source.table,targetTable:name,blocked:[],steps:[]};
            const member=name==='teams'||name==='staff';
            const parent=name==='teams'?'staff':'teams';
            const dependsOn=member?[parent]:name==='details'?['staff']:[];
            if(graph&&name==='staff')dependsOn.push('stores');
            const embedded=engine==='sqlite'&&member?' REFERENCES '+parent+'(id)':'';
            const timed=engine==='mysql'&&name==='staff';
            const clocks=timed?', modified DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP':'';
            const steps=[{kind:'table',name,id:name,sql:'CREATE TABLE '+name+' (id INTEGER PRIMARY KEY, ref INTEGER'+embedded+clocks+')',dependsOn}];
            if(member&&engine!=='sqlite')steps.push({kind:'foreign-keys',id:'fk-'+name,name,dependsOn:['teams','staff'],
              sql:'ALTER TABLE '+name+' ADD CONSTRAINT fk_'+name+' FOREIGN KEY (ref) REFERENCES '+parent+' (id)'});
            return {mode,sourceTable:source.table,targetTable:name,blocked:[],steps,
              ...(timed?{clockColumns:{onInsert:['modified'],onUpdate:['modified']}}:{}),
              ...(member?{cycle:['teams','staff']}:{}),...(name==='teams'&&graph?{existingParents:['regions']}:{}),
            };
          });
          const tables=graph?[all[2],all[0],all[1],...all.slice(3)]:all;
          const [first,second]=tables;
          if(fault==='missing')delete first.cycle;
          if(fault==='orphan')first.cycle.push('unknown');
          if(fault==='repeat')first.cycle.push('teams');
          if(fault==='reverse')tables.reverse();
          if(fault==='mismatch')second.cycle.reverse();
          if(fault==='fake')first.steps[0].dependsOn=[];
          if(fault==='foreign')first.steps[0].dependsOn=['fk-staff'];
          if(fault==='missing-fk')second.steps.pop();
          if(fault==='wrong-name')second.steps[1].name='teams';
          if(fault==='wrong-kind')second.steps[1].kind='index';
          if(fault==='incomplete')first.steps[1].dependsOn.pop();
          if(fault==='order')second.steps[1].dependsOn.reverse();
          if(fault==='self')first.steps[0].dependsOn.push('teams');
          if(fault==='duplicate')second.steps[1].id='teams';
          if(fault==='blocked')second.blocked=['关联表无法创建'];
          if(fault==='sqlite-extra')second.steps.push({kind:'foreign-keys',id:'fk',name:'staff',sql:'ALTER TABLE staff',dependsOn:['teams','staff']});
          log.plan={engine,production:log.prod,token:'review',expiresAt:Date.now()+300000,tables};
          return {kind:'preview',plan:structuredClone(log.plan)};
        }
        if(req.action!=='apply')throw Error();
        log.applies.push(req);
        const tables=log.plan.tables;
        const steps=req.selected.map(id=>{
          const t=tables.find(t=>t.steps.some(s=>s.id===id));
          const {name,kind}=t.steps.find(s=>s.id===id);
          return {name,kind,targetTable:t.targetTable,status:'applied',...(t.existingParents?{existingParents:t.existingParents}:{})};
        });
        if(fault==='receipt-order')[steps[1],steps[2]]=[steps[2],steps[1]];
        if(fault==='partial'||fault==='partial-ready'){
          steps[2].status='unknown';steps[3].status='not-run';
        }
        if(fault==='split')steps[1].status='not-run';
        if(fault==='rollback')steps.forEach((s,i)=>s.status=i<2?'rolled-back':i===2?'failed':'not-run');
        if(fault==='unknown')steps.forEach(s=>s.status='unknown');
        if(fault==='undone')steps.forEach(s=>s.status='rolled-back');
        if(fault==='broken-tail')steps[1].status='failed';
        if(fault==='mysql-failed')steps[3].status='failed';
        const transferReady=fault==='partial-ready'||steps.every(s=>s.status==='applied');
        targetTables=targetTables.concat(tables.filter(t=>t.mode==='create').map(t=>({...targetTables[0],table:t.targetTable})));
        return {kind:'report',report:{completedAt:new Date().toISOString(),message:'已回查部署',reportToken:'receipt',transferReady,steps}};
      }
    }};
  `},bundle:true,write:false,outdir:'test-output',define:{'process.env.NODE_ENV':'"development"'},
});
const styles=await buildCss({logLevel:'error',build:{write:false,rollupOptions:{input:'src/renderer/index.css'}}});
const browser=await chromium.launch();
try {
  const page=await browser.newPage({viewport:{width:410,height:610}});
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.setDefaultTimeout(4000);
  await page.route('http://localhost/',r=>r.fulfill({contentType:'text/html',body:'<!doctype html><html lang="zh-CN"><body><div id="root"></div></body></html>'}));
  await page.goto('http://localhost/');
  await page.addStyleTag({content:styles.output.find(x=>x.fileName.endsWith('css')).source});
  await page.addScriptTag({content:bundle.outputFiles.find(x=>x.path.endsWith('.js')).text});
  const dialog=page.getByRole('dialog');
  const field=name=>dialog.getByLabel(name,{exact:true});
  const button=name=>dialog.getByRole('button',{name,exact:true});
  const press=name=>button(name).click();
  const pick=name=>field(name+' · 新建表 '+name);
  const entry=name=>field('输入完整目标表名 '+name+' *');
  const open=async(engine,fault='',prod=false,graph=false)=>{
    await page.evaluate(args=>test.open(...args),[engine,fault,prod]);
    await dialog.getByText('请选择另一张表。',{exact:true}).waitFor();
    const extra=graph?['staff','stores','details','existing']:['staff'];
    for (const [i,name] of extra.entries()){
      await press('添加表对');
      await field('参考表 '+(i+2)+' *').selectOption(name);
      if (name==='existing'){
        await field('目标操作 '+(i+2)).selectOption('reference');
        await field('目标表 '+(i+2)+' *').selectOption('regions');
      }
    }
    await press('重新预览');
  };
  const applied=()=>page.evaluate(()=>test.applies);
  const fits=async()=>assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth&&el.getBoundingClientRect().width<=innerWidth));
  const confirm='已核对上述目标表和 SQL，确认变更结构';
  const choose=async(engine,fault='')=>{
    await open(engine,fault);
    await pick('staff').check();
    assert.ok(await pick('teams').isChecked());
    await press('核对部署');
    if(engine==='mysql'){
      await dialog.getByText('新增时默认使用目标库的当前日期或时间 · modified',{exact:true}).waitFor();
      await dialog.getByText('行内容变化时自动记录更新时间 · modified',{exact:true}).waitFor();
    }
    await field(confirm).check();
    await press('确认部署 '+(engine==='sqlite'?2:4)+' 步');
  };
  const prepare=button('准备传输新表数据');
  const noHandoff=async()=>{
    assert.equal(await prepare.count(),0);
    assert.equal(await button('重新预览未执行的表').count(),0);
  };
  await open('postgresql','',true,true);
  await dialog.getByText(/循环外键 · 2 张表一起创建/).waitFor();
  await fits();
  assert.ok(await pick('staff').isDisabled()&&await pick('teams').isDisabled());
  await pick('stores').check();
  await pick('teams').focus();
  await page.keyboard.press('Space');
  assert.ok(await pick('staff').isChecked()&&await pick('teams').isChecked());
  await pick('details').check();
  await pick('stores').uncheck();
  for(const table of ['teams','staff','details'])assert.ok(await pick(table).isDisabled()&&!await pick(table).isChecked());
  await pick('stores').check();
  await pick('staff').check();
  await pick('details').check();
  await pick('teams').uncheck();
  assert.ok(!await pick('staff').isChecked()&&!await pick('details').isChecked());
  await pick('staff').check();
  await press('核对部署');
  await fits();
  await dialog.getByText(/引用已有父表 existing → regions/).waitFor();
  const content=await dialog.innerText();
  let at=-1;
  for(const sql of ['CREATE TABLE stores','CREATE TABLE teams','CREATE TABLE staff','ALTER TABLE teams','ALTER TABLE staff']){
    const index=content.indexOf(sql);
    assert.ok(index>at,'step order: '+sql);
    at=index;
  }
  assert.equal(await dialog.getByRole('textbox').count(),3);
  await entry('stores').fill('stores');
  await entry('teams').fill('teams');
  assert.ok(await button('确认部署 5 步').isDisabled());
  await entry('staff').fill('staff');
  await press('确认部署 5 步');
  await prepare.waitFor();
  const [request]=await applied();
  assert.deepEqual(request.selected,['stores','teams','staff','fk-teams','fk-staff']);
  assert.deepEqual(request.confirmTables,['stores','teams','staff']);
  await prepare.click();
  const atomic=field('整批事务');
  const include=name=>field('传输目标表 '+name);
  assert.ok(await atomic.isChecked()&&await atomic.isDisabled());
  await include('staff').uncheck();
  assert.ok(!await include('teams').isChecked()&&await include('stores').isChecked());
  assert.ok(!await atomic.isChecked()&&await atomic.isDisabled());
  await include('teams').check();
  assert.ok(await include('staff').isChecked()&&await atomic.isChecked());
  await include('stores').uncheck();
  await press('预检批次');
  await dialog.getByText(/已记录传输范围/).waitFor();
  const [transfer]=await page.evaluate(()=>test.transfer);
  assert.equal(transfer.action,'preview-created');
  assert.equal(transfer.reportToken,'receipt');
  assert.equal(transfer.atomic,true);
  assert.deepEqual(transfer.items.map(t=>t.target.table),['teams','staff']);
  for(const fault of ['missing','orphan','repeat','reverse','mismatch','fake','foreign','missing-fk','wrong-name','wrong-kind',
    'incomplete','order','self','duplicate','blocked','sqlite-extra']){
    await open(fault==='sqlite-extra'?'sqlite':'postgresql',fault);
    await dialog.getByText(/预览中的表或前置步骤与请求不符/).waitFor();
    assert.equal(await button('核对部署').count(),0);
    assert.deepEqual(await applied(),[]);
  }
  await page.evaluate(()=>document.documentElement.dataset.cbTheme='dark');
  await choose('sqlite');
  await prepare.waitFor();
  assert.deepEqual((await applied())[0].selected,['teams','staff']);
  await fits();
  await choose('sqlite','split');
  await dialog.getByText(/无法确认部署结果/).waitFor();
  await noHandoff();
  await choose('postgresql','rollback');
  await dialog.getByText(/已生效 0 \/ 4 步/).waitFor();
  await noHandoff();
  for (const status of ['unknown','undone']){
    await choose('sqlite',status);
    await dialog.getByText(/已生效 0 \/ 2 步/).waitFor();
    await noHandoff();
  }
  await choose('mysql','mysql-failed');
  await dialog.getByText(/已生效 3 \/ 4 步/).waitFor();
  await noHandoff();
  await choose('mysql','partial');
  await dialog.getByText(/已生效 2 \/ 4 步/).waitFor();
  assert.match(await dialog.innerText(),/外键/);
  await noHandoff();
  for(const fault of ['partial-ready','receipt-order','broken-tail','undone']){
    await choose('mysql',fault);
    await dialog.getByText(/无法确认部署结果/).waitFor();
    await noHandoff();
  }
  assert.deepEqual(errors,[]);
  console.log('PASS cycle ordering, linked selection, production approval, atomic handoff, invalid graph/receipt, rollback and partial MySQL DDL');
} finally {await browser.close();}

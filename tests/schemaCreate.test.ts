import {EventEmitter} from 'node:events';
import {expect,it,vi} from 'vitest';
import type {WebContents} from 'electron';
import type {CreateDefinition,CreateParent,CycleResult,SqlSchemaCreate,SqlSchemaCycle} from '../sdk/adapter';
import {deploymentGroups,deploymentOrder,deploymentSteps,type DeploymentResult,type SchemaDeploymentRequest} from '../src/shared/types/schemaDeployment';
import {SchemaDeployments} from '../plugins/workbenches/data/src/main/ipc/schemaDeployment';
import {executeCycle,prepareCycle} from '../plugins/workbenches/data/src/main/ipc/schemaCycle';
import type {CreatePlan} from '../plugins/workbenches/data/src/main/ipc/schemaCreate';

function startup() {
  const owner=Object.assign(new EventEmitter(),{isDestroyed:()=>false}) as unknown as WebContents;
  const scope={database:'shop',connectionId:'secret-session'};
  const pairs=['a','b'].map(n=>({mode:'create' as const,source:{...scope,table:'from_'+n},target:{...scope,table:'to_'+n}}));
  const definition:CreateDefinition={columns:[{name:'sku',type:'TEXT',nullable:false,defaultValue:null},
    {name:'amount',type:'INTEGER',nullable:true,defaultValue:null}],primaryKey:['sku'],indexes:[],uniqueConstraints:[],foreignKeys:[]};
  const options={tamper:false,lost:false,revision:'9',namespace:'1',mismatch:false,deny:'',failSource:false};
  const occupied=new Set<string>(),writes:string[]=[];
  const driver:SqlSchemaCreate=async req=>{
    if(req.action==='reference')throw Error('No existing reference in this fixture');
    const suffix=req.table.at(-1)!;
    if(req.action==='source') {
      if(options.failSource)throw Error('private table comment and credentials');
      return {kind:'source',identity:suffix.repeat(64),revision:options.revision.repeat(64),definition};
    }
    const text=definition.columns[0].defaultValue;
    const sql='CREATE TABLE main."'+req.table+'" ("sku" TEXT NOT NULL'+
      (text?.kind==='clock'?' DEFAULT '+text.value:text?" DEFAULT '"+text.value.replaceAll("'","''")+"'":'')+', "amount" INTEGER, PRIMARY KEY ("sku")'+
      (definition.uniqueConstraints.length?', CONSTRAINT "uq_amount" UNIQUE ("amount")':'')+')';
    const identity=options.namespace+suffix.repeat(63);
    if(occupied.has(req.table))throw Error('private name');
    const indexSql=definition.indexes.map(i=>'CREATE '+(i.unique?'UNIQUE ':'')+'INDEX main."'+i.name+'" ON "'+req.table+'" ("'+i.columns.join('", "')+'")');
    if(req.action==='probe')return {kind:'missing',identity,sql:options.tamper?sql+'; SELECT 1':sql,indexSql};
    expect(req.expected).toBe(identity);
    expect(req.sql).toBe(sql);
    expect(req.indexSql).toEqual(indexSql);
    expect(req.definition).toEqual(definition);
    writes.push(req.table);
    occupied.add(req.table);
    if(options.lost)throw Error('提交结果未知，private details');
    return {kind:'created',identity:'2'+suffix.repeat(63),rows:0,definition:options.mismatch?
      {...definition,primaryKey:[]}:definition};
  };
  const session={config:{type:'sqlite',env:'prod',readOnly:false,filePath:'shop',productionDatabases:[] as string[]}};
  const adapter={capabilities:{'sql.schema-create':driver as SqlSchemaCreate|undefined}};
  const approve=vi.fn(async (_id:string,{table}:{table?:string})=>table!==options.deny);
  const registry={getSession:()=>session,getSqlAdapter:()=>adapter};
  let saved='';
  const host=new SchemaDeployments(registry as never,approve,async read=>{saved=read();return true;});
  const run=(req:SchemaDeploymentRequest)=>host.run(owner,req,1,()=>{});
  const preview={action:'preview' as const,requestId:'preview',pairs};
  async function prepare(){
    const p=await run(preview);
    if(p.kind!=='preview')throw Error(JSON.stringify(p));
    const apply={action:'apply' as const,requestId:'apply',token:p.plan.token,
      selected:p.plan.tables.map(t=>t.steps[0].id),confirmTables:['to_a','to_b']};
    return {plan:p.plan,apply};
  }
  return {host,owner,run,prepare,preview,options,occupied,writes,approve,definition,session,adapter,saved:()=>saved};
}

it('仅将已建成的表交给原窗口，收回旧预览且独立保留审计记录',async()=>{
  const h=startup();
  const [first,second]=h.preview.pairs;
  for(const p of [first,second])p.target.connectionId='target';
  const original=h.adapter.capabilities['sql.schema-create']!;
  let revision='5';
  h.adapter.capabilities['sql.schema-create']=async (req,signal)=>{
    if(req.action==='reference' && h.occupied.has(req.table)) return {kind:'reference',definition:h.definition,
      identity:'c'.repeat(64),revision:revision.repeat(64)};
    return original(req,signal);
  };
  const {apply}=await h.prepare();
  const done=await h.run({...apply,selected:apply.selected.slice(0,1),confirmTables:['to_a']});
  if(done.kind!=='report')throw Error(JSON.stringify(done));
  expect(done.report.transferReady).toBe(true);
  const {reportToken}=done.report;
  const item={source:first.source,target:first.target,mode:'append' as const,
    mapping:['sku','amount'].map(source=>({source,target:source}))};
  let epoch=1;
  const open=(candidate:typeof item=item,owner=h.owner)=>h.host.createdTransfer(owner,()=>epoch,reportToken,[candidate]);
  expect(()=>open(item,startup().owner)).toThrow();
  expect(()=>open({...item,source:second.source,target:second.target})).toThrow();
  expect(()=>open({...item,source:second.source})).toThrow();
  expect(()=>open({...item,mapping:item.mapping.slice(0,1)})).toThrow();
  expect(()=>open({...item,mode:'upsert'} as unknown as typeof item)).toThrow();
  const firstPlan=open(),competing=open();
  const verify=(plan=firstPlan)=>plan.verify(['to_a'],new AbortController().signal,()=>{});
  const check=async()=>{await verify();};
  await check();
  revision='6';
  await expect(check()).rejects.toThrow();
  revision='5';
  epoch=2;
  await expect(check()).rejects.toThrow();
  epoch=1;
  await check();
  firstPlan.claim();
  expect(()=>open()).toThrow();
  await expect(verify(competing)).rejects.toThrow();
  await check();
  expect(await h.run({action:'export',reportToken})).toMatchObject({kind:'export',saved:true});
  expect(h.saved()).not.toMatch(/from_a|secret|revision|identity|sku|amount/);
  h.owner.emit('did-navigate');
  await expect(check()).rejects.toThrow();
});

it('独立回读失效时仍保留已生效的建表回执，禁用快捷传输，审计可导出',async()=>{
  const h=startup();
  for(const pair of h.preview.pairs)pair.target.connectionId='other';
  const done=await h.run((await h.prepare()).apply);
  if(done.kind!=='report')throw Error(JSON.stringify(done));
  expect(done.report.transferReady).toBe(false);
  expect(done.report.steps.map(s=>s.status)).toEqual(['applied','applied']);
  expect(()=>h.host.createdTransfer(h.owner,()=>1,done.report.reportToken,[])).toThrow();
  expect(await h.run({action:'export',reportToken:done.report.reportToken})).toEqual({kind:'export',saved:true});
  expect(h.saved()).not.toMatch(/transferReady|reportToken|targetId|secret-session/);
});

it('orders strong components once and keeps dependencies outside the cycle ahead of the group',()=>{
  const create=(id:string,...dependsOn:string[])=>({mode:'create' as const,
    steps:[{id,dependsOn,name:id,kind:'table' as const,sql:''}]});
  const leaf=create('leaf','second','first'),first=create('first','root');
  const second=create('second','root'),root=create('root'),other=create('other');
  const graph=[leaf,first,other,root,second];
  const ordered=[root,second,first,leaf,other];
  expect(deploymentOrder(graph)).toEqual(ordered);
  expect(deploymentOrder(ordered)).toEqual(ordered);
  expect(deploymentOrder([leaf,first,second])).toBeUndefined();
  root.steps[0].dependsOn=['first'];
  expect(deploymentGroups(graph)).toEqual([[first,root],[second],[leaf],[other]]);
  root.steps[0].dependsOn=['second'];
  expect(deploymentGroups(graph)).toEqual([[root,second],[first],[leaf],[other]]);
  root.steps[0].dependsOn=['leaf'];
  expect(deploymentGroups(graph)).toEqual([[leaf,first,root,second],[other]]);
  root.steps[0].dependsOn=['root'];
  expect(deploymentOrder(graph)).toBeUndefined();
  expect(deploymentOrder([other,other])).toBeUndefined();
});

function related() {
  const h=startup();
  const parent=structuredClone(h.definition),child=structuredClone(h.definition);
  child.foreignKeys=[{name:'fk_parent',columns:['sku'],table:'from_b',references:['sku'],
    onDelete:'CASCADE',onUpdate:'RESTRICT'}];
  const existing=structuredClone(parent);
  existing.columns.push({name:'regional',type:'TEXT',nullable:true,defaultValue:null});
  const changes={drift:false,swap:false,reuse:false,revision:'7',same:false};
  h.adapter.capabilities['sql.schema-create']=async req=>{
    const a=req.table.endsWith('a');
    const original=a?child:parent;
    if(req.action==='source')return {kind:'source',identity:(a?'a':'b').repeat(64),revision:'f'.repeat(64),definition:original};
    if(req.action==='reference'){
      if(!changes.reuse||req.table!=='to_b')throw Error('unreviewed parent');
      return {kind:'reference',identity:(changes.same?'b':'3').repeat(64),revision:changes.revision.repeat(64),definition:existing};
    }
    const identity=(a?'2':'3').repeat(64);
    const references=req.definition.foreignKeys.map(k=>', CONSTRAINT "'+k.name+'" FOREIGN KEY ("sku") REFERENCES "'+
      (changes.swap?'from_b':k.table)+'" ("sku") ON DELETE '+k.onDelete+' ON UPDATE '+k.onUpdate).join('');
    const sql='CREATE TABLE main."'+req.table+'" ("sku" TEXT NOT NULL, "amount" INTEGER, PRIMARY KEY ("sku")'+references+')';
    if(req.action==='probe')return {kind:'missing',identity,sql,indexSql:[]};
    if(req.table==='to_a' && req.definition.foreignKeys[0].table!=='to_a'){
      expect(req.parents).toEqual(changes.reuse?
        [{kind:'existing',table:'to_b',identity:'3'.repeat(64),revision:'7'.repeat(64),definition:existing}]:
        [{kind:'created',table:'to_b',identity:'d'.repeat(64),definition:parent}]);
    } else expect(req.parents).toEqual([]);
    h.writes.push(req.table);
    if(!a && changes.drift)child.foreignKeys[0].onDelete='RESTRICT';
    return {kind:'created',identity:(a?'c':'d').repeat(64),definition:req.definition,rows:0};
  };
  return {...h,parent,child,changes,existing};
}

it('binds the complete reviewed cycle to one driver call, validates each receipt and never falls back',async()=>{
  for(const fault of ['none','partial','order','denied','drift','missing-proof','lost','duplicate','forged','client']){
    const h=related();
    h.parent.foreignKeys=[{...h.child.foreignKeys[0],table:'from_a'}];
    const writes:string[]=[];
    const cycle:SqlSchemaCycle=async req=>{
      if(req.action==='probe')return {kind:'ready'};
      writes.push(...req.members.map(m=>m.table));
      if(fault==='lost')throw Error('private table and path');
      const tables=req.members.map((m,i)=>({table:m.table,identity:(i?'c':'d').repeat(64),definition:m.definition,rows:0 as const}));
      if(fault==='missing-proof')tables.pop();
      if(fault==='duplicate')tables[1].identity=tables[0].identity;
      if(fault==='forged')tables[1].definition.foreignKeys=[];
      return {kind:'created',tables};
    };
    Object.assign(h.adapter.capabilities,{'sql.schema-cycle':cycle});
    const response=await h.run(h.preview);
    if(response.kind!=='preview')throw Error(JSON.stringify(response));
    const {tables,token}=response.plan;
    expect(tables.map(t=>t.cycle)).toEqual([['to_a','to_b'],['to_a','to_b']]);
    expect(tables[0].steps[0].sql).toContain('REFERENCES "to_b"');
    const selected=tables.map(t=>t.steps[0].id),confirmTables=['to_a','to_b'];
    if(fault==='partial'){selected.pop();confirmTables.pop();}
    if(fault==='order')selected.reverse();
    h.approve.mockImplementation(async(_id,{table})=>{
      if(table==='to_b' && fault==='drift')h.child.foreignKeys[0].onDelete='SET DEFAULT';
      return fault!=='denied'||table!=='to_b';
    });
    const result=await h.run({action:'apply',token,requestId:'cycle',selected,confirmTables,
      ...(fault==='client'?{cycle:['to_a','to_b']}:{}),
    });
    expect(h.writes).toEqual([]);
    if(['partial','order','denied','drift','client'].includes(fault)){
      expect(result.kind,fault).toBe('error');
      expect(writes).toEqual([]);
      continue;
    }
    expect(writes).toEqual(['to_a','to_b']);
    expect(result).toMatchObject({kind:'report',report:{steps:[0,1].map(()=>({status:fault==='none'?'applied':'unknown'}))}});
    expect(JSON.stringify(result)).not.toMatch(/private|FOREIGN KEY|secret-session/);
  }
});

it('accepts only possible partial results in exact CREATE then ALTER order and never exports a partial proof',async()=>{
  type Status=Extract<CycleResult,{kind:'partial'}>['statuses'][number];
  async function check(engine:'postgresql'|'mysql'|'sqlite',statuses:Status[],valid:boolean){
    const {preview,definition}=startup();
    const group=preview.pairs.map(({source,target,mode},i):CreatePlan=>{
      const parent=preview.pairs[1-i];
      const column={name:'id',type:engine==='mysql'?'int':engine==='postgresql'?'integer':'INTEGER',nullable:false,defaultValue:null};
      const fk={name:'fk_'+i,columns:['id'],references:['id'],onDelete:'RESTRICT' as const,onUpdate:'RESTRICT' as const};
      const base={...definition,columns:[column],primaryKey:['id'],
        ...(engine==='mysql'?{mysql:{charset:'utf8mb4',collation:'utf8mb4_bin'}}:{})};
      const schema=engine==='postgresql'?{schema:'public'}:{};
      return {mode,pair:{mode,source:{...source,...schema},target:{...target,...schema}},existingParents:[],blocked:[],
        source:{kind:'source',identity:String(i).repeat(64),revision:'7'.repeat(64),
          definition:{...base,foreignKeys:[{...fk,table:parent.source.table}]}},
        definition:{...base,foreignKeys:[{...fk,table:parent.target.table}]},
        target:{kind:'missing',identity:String(i+2).repeat(64),sql:'',indexSql:[]},
        steps:[{kind:'table',id:target.table,name:target.table,sql:'',dependsOn:[parent.target.table]}]};
    });
    prepareCycle(engine,group);
    const results=deploymentSteps(group).map(({step}):DeploymentResult=>({
      targetTable:step.name,kind:step.kind,name:step.name,status:'not-run'}));
    const tables=['to_a','to_b'];
    expect(results.map(row=>row.name)).toEqual(engine==='sqlite'?tables:[...tables,...tables]);
    expect(results.map(row=>row.kind)).toEqual(engine==='sqlite'?['table','table']:['table','table','foreign-keys','foreign-keys']);
    const created=new Map<string,CreateParent>();
    const execute=executeCycle(engine,group,async()=>({kind:'partial',statuses}),new AbortController().signal,[],results,created);
    if(valid)expect(await execute).toBe(false);
    else await expect(execute).rejects.toThrow(/不完整/);
    expect(results.map(row=>row.status)).toEqual(valid?statuses:results.map(()=>'unknown'));
    expect(created.size).toBe(0);
  }
  await check('mysql',['applied','applied','unknown','not-run'],true);
  await check('mysql',['applied','failed','not-run','not-run'],true);
  await check('postgresql',['rolled-back','rolled-back','failed','not-run'],true);
  await check('sqlite',['rolled-back','rolled-back'],true);
  await check('mysql',['applied','applied','applied','applied'],false);
  await check('mysql',['rolled-back','failed','not-run','not-run'],false);
  await check('mysql',['unknown','applied','not-run','not-run'],false);
  await check('postgresql',['applied','applied','failed','not-run'],false);
  await check('sqlite',['failed'],false);
  await check('sqlite',['unknown','not-run'],false);
});

it('references a reviewed parent without rewriting it, submitting a parent step or exposing its definition',async()=>{
  const h=related();
  h.changes.reuse=true;
  const [child,parent]=h.preview.pairs;
  const req={...h.preview,pairs:[child,{...parent,mode:'reference' as const}]};
  const result=await h.run(req);
  if(result.kind!=='preview')throw Error(JSON.stringify(result));
  expect(result.plan.tables).toMatchObject([
    {mode:'create',existingParents:['to_b'],steps:[{name:'to_a',dependsOn:[]}]},
    {mode:'reference',sourceTable:'from_b',targetTable:'to_b',steps:[],blocked:[]},
  ]);
  expect(JSON.stringify(result)).not.toContain('regional');
  const apply={action:'apply' as const,token:result.plan.token,requestId:'fresh',
    selected:[result.plan.tables[0].steps[0].id],confirmTables:['to_a']};
  const done=await h.run(apply);
  expect(done).toMatchObject({kind:'report',report:{steps:[
    {targetTable:'to_a',status:'applied',existingParents:['to_b']},
  ]}});
  expect(h.approve).toHaveBeenCalledOnce();
  expect(h.approve.mock.calls[0][1]).toMatchObject({table:'to_a',action:expect.stringContaining('引用已有父表 to_b')});
  expect(JSON.stringify(done)).not.toMatch(/regional|CASCADE|revision|identity/);
  expect((await h.run(apply)).kind).toBe('error');
  expect(h.writes).toEqual(['to_a']);
});

it('requires explicit and relevant parent pairs and proves the same unique keys on both sides',async()=>{
  for(const fault of ['missing','unused','wrong-key','origin-key','wrong-type','same','no-access','bad-revision']){
    const h=related();
    h.changes.reuse=fault!=='no-access';
    h.changes.same=fault==='same';
    if(fault==='wrong-key')h.existing.primaryKey=[];
    if(fault==='origin-key')h.parent.primaryKey=[];
    if(fault==='wrong-type')h.existing.columns[0].type='INTEGER';
    if(fault==='unused')h.child.foreignKeys=[];
    if(fault==='bad-revision')h.changes.revision='?';
    const [child,parent]=h.preview.pairs;
    const pairs=fault==='missing'?[child]:[child,{...parent,mode:'reference' as const}];
    expect((await h.run({...h.preview,pairs})).kind,fault).toBe('error');
    expect(h.writes).toEqual([]);
  }
});

it('rechecks the parent after approval and refuses stale evidence, extra confirmations and client proofs',async()=>{
  for(const fault of ['target','source','revision','confirm','client','denied']){
    const h=related();
    h.changes.reuse=true;
    const [child,parent]=h.preview.pairs;
    const result=await h.run({...h.preview,pairs:[{...parent,mode:'reference'},child]});
    if(result.kind!=='preview')throw Error(JSON.stringify(result));
    h.approve.mockImplementation(async()=>{
      if(fault==='target')h.existing.columns[2].name='other';
      if(fault==='source')h.parent.columns[1].name='other';
      if(fault==='revision')h.changes.revision='8';
      return fault!=='denied';
    });
    const request={action:'apply' as const,token:result.plan.token,requestId:'retry',
      selected:[result.plan.tables[1].steps[0].id],confirmTables:fault==='confirm'?['to_b','to_a']:['to_a'],
      ...(fault==='client'?{parents:[]}:{}),
    };
    expect((await h.run(request)).kind,fault).toBe('error');
    expect(h.writes).toEqual([]);
  }
});

it('orders renamed parent first and checks the approved foreign key and parent proof before the child',async()=>{
  for(const mode of ['success','missing-step','out-of-order','source-drift','late-drift','forged-sql','cycle','absent','wrong-key']){
    const h=related();
    if(mode==='forged-sql')h.changes.swap=true;
    if(mode==='cycle')h.parent.foreignKeys=[{...h.child.foreignKeys[0],table:'from_a'}];
    if(mode==='absent')h.child.foreignKeys[0].table='external';
    if(mode==='wrong-key')h.parent.primaryKey=[];
    const response=await h.run(h.preview);
    if(['forged-sql','cycle','absent','wrong-key'].includes(mode)){
      expect(response.kind,mode).toBe('error');
      if(mode==='cycle'||mode==='absent')expect(JSON.stringify(response)).toMatch(/循环|父表/);
      expect(h.writes).toEqual([]);
      continue;
    }
    if(response.kind!=='preview')throw Error(JSON.stringify(response));
    const {plan}=response;
    expect(plan.tables.map(t=>t.targetTable)).toEqual(['to_b','to_a']);
    const [p,c]=plan.tables.map(t=>t.steps[0]);
    expect(c.dependsOn).toEqual([p.id]);
    expect(c.sql).toContain('CONSTRAINT "fk_parent" FOREIGN KEY ("sku") REFERENCES "to_b" ("sku") ON DELETE CASCADE ON UPDATE RESTRICT');
    if(mode==='source-drift')h.child.foreignKeys[0].onDelete='RESTRICT';
    h.changes.drift=mode==='late-drift';
    const selected=mode==='missing-step'?[c.id]:mode==='out-of-order'?[c.id,p.id]:[p.id,c.id];
    const confirmTables=mode==='missing-step'?['to_a']:['to_b','to_a'];
    const result=await h.run({action:'apply',requestId:'apply',token:plan.token,selected,confirmTables});
    if(mode==='success'||mode==='late-drift'){
      expect(result).toMatchObject({kind:'report',report:{steps:[{status:'applied'},
        {status:mode==='success'?'applied':'not-run'}]}});
      expect(h.writes).toEqual(mode==='success'?['to_b','to_a']:['to_b']);
      expect(h.approve.mock.calls[1][1]).toMatchObject({action:expect.stringContaining('1 个外键')});
      expect(JSON.stringify(result)).not.toMatch(/fk_parent|REFERENCES|CASCADE/);
    }else {
      expect(result.kind).toBe('error');
      expect(h.writes).toEqual([]);
    }
  }
});

it('rewrites a self-reference without introducing a dependency on its own step',async()=>{
  const h=related();
  h.child.foreignKeys[0].table='from_a';
  const {plan,apply}=await h.prepare();
  const [self]=plan.tables[0].steps;
  expect(self.dependsOn).toEqual([]);
  expect(self.sql).toContain('REFERENCES "to_a"');
  expect(await h.run(apply)).toMatchObject({kind:'report',report:{steps:[{status:'applied'},{status:'applied'}]}});
});

it('previews only empty tables, verifies host-owned DDL and exports a redacted one-shot receipt',async()=>{
  const h=startup();
  const {plan,apply}=await h.prepare();
  expect(h.writes).toEqual([]);
  expect(plan.tables.map(t=>[t.mode,t.steps[0].kind,t.steps[0].name])).toEqual([
    ['create','table','to_a'],['create','table','to_b']]);
  plan.tables[0].steps[0].sql='injected';
  const res=await h.run(apply);
  if(res.kind!=='report')throw Error('missing report');
  expect(h.writes).toEqual(['to_a','to_b']);
  expect(h.approve).toHaveBeenCalledTimes(2);
  expect(res.report.steps.map(s=>s.status)).toEqual(['applied','applied']);
  expect(await h.run({action:'export',reportToken:res.report.reportToken})).toEqual({kind:'export',saved:true});
  expect(h.saved()).not.toMatch(/sku|secret|private|CREATE|injected/);
  expect((await h.run(apply)).kind).toBe('error');
});

it('binds the complete ordered index SQL to one table choice and redacts the receipt',async()=>{
  const h=startup();
  h.definition.indexes.push({name:'ix_amount',columns:['amount','sku'],unique:false},{name:'ix_product',columns:['sku'],unique:false});
  const {plan,apply}=await h.prepare();
  const [first]=plan.tables;
  expect(first.steps).toHaveLength(1);
  expect(first.steps[0].sql.split(';\n').slice(1)).toEqual([
    'CREATE INDEX main."ix_amount" ON "to_a" ("amount", "sku")',
    'CREATE INDEX main."ix_product" ON "to_a" ("sku")',
  ]);
  first.steps[0].sql='forged';
  const response=await h.run({...apply,selected:apply.selected.slice(0,1),confirmTables:['to_a']});
  if(response.kind!=='report')throw Error('missing report');
  expect(h.approve).toHaveBeenCalledWith('secret-session',expect.objectContaining({action:expect.stringContaining('2 个普通索引')}));
  expect(h.writes).toEqual(['to_a']);
  await h.run({action:'export',reportToken:response.report.reportToken});
  expect(h.saved()).not.toMatch(/ix_|sku|amount|INDEX|forged/);
});

it('keeps SQLite unique key precedence and refuses a reordered plan after approval',async()=>{
  const h=startup();
  h.definition.indexes.push({name:'z_first',columns:['amount','sku'],unique:true},
    {name:'i_normal',columns:['sku'],unique:false},{name:'a_last',columns:['amount'],unique:true});
  const {plan,apply}=await h.prepare();
  const sql=plan.tables[0].steps[0].sql;
  expect(sql.indexOf('z_first')).toBeLessThan(sql.indexOf('a_last'));
  h.definition.indexes.reverse();
  expect((await h.run(apply)).kind).toBe('error');
  expect(h.writes).toEqual([]);
});

it('distinguishes a native clock from the identically spelled literal throughout approval and readback',async()=>{
  for(const mode of ['ok','probe','approval','receipt']){
    const h=startup();
    const clock={kind:'clock' as const,value:'CURRENT_TIMESTAMP' as const,precision:null};
    const literal={kind:'text' as const,value:clock.value};
    h.definition.columns[0].defaultValue=clock;
    const driver=h.adapter.capabilities['sql.schema-create']!;
    h.adapter.capabilities['sql.schema-create']=async(req,signal)=>{
      const result=structuredClone(await driver(req,signal));
      if(mode==='probe' && result.kind==='missing')result.sql=result.sql.replace(clock.value,"'CURRENT_TIMESTAMP'");
      if(mode==='receipt' && result.kind==='created')result.definition.columns[0].defaultValue=literal;
      return result;
    };
    if(mode==='probe'){
      expect((await h.run(h.preview)).kind).toBe('error');
      expect(h.writes).toEqual([]);
      continue;
    }
    const {plan,apply}=await h.prepare();
    const [step]=plan.tables[0].steps;
    expect(step.sql).toContain('DEFAULT CURRENT_TIMESTAMP,');
    if(mode==='approval')h.approve.mockImplementation(async()=>{
      h.definition.columns[0].defaultValue=literal;
      return true;
    });
    const response=await h.run({...apply,selected:[step.id],confirmTables:['to_a']});
    expect(h.approve).toHaveBeenCalledWith('secret-session',expect.objectContaining({
      action:expect.stringContaining('含 1 个当前时间或日期默认值')}));
    if(mode==='approval'){
      expect(response.kind).toBe('error');
      expect(h.writes).toEqual([]);
    }else{
      if(response.kind!=='report')throw Error('missing report');
      expect(response.report.steps[0].status).toBe(mode==='ok'?'applied':'unknown');
      await h.run({action:'export',reportToken:response.report.reportToken});
      expect(h.saved()).not.toMatch(/CURRENT_TIMESTAMP|DEFAULT|sku/);
    }
  }
});

it('refuses untyped clock expressions and update flags on SQLite before approval',async()=>{
  for(const invalid of [{precision:0},{precision:undefined},{value:'now'},{value:'CURRENT_TIME()'},
    {value:'CURRENT_TIMESTAMP; SELECT 1'},{expression:'CURRENT_TIMESTAMP'},{updateClock:true}]){
    const h=startup(),column=h.definition.columns[0];
    column.defaultValue={kind:'clock',value:'CURRENT_TIMESTAMP',precision:null};
    Object.assign('updateClock' in invalid?column:column.defaultValue,invalid);
    expect((await h.run(h.preview)).kind).toBe('error');
    expect(h.approve).not.toHaveBeenCalled();
    expect(h.writes).toEqual([]);
  }
});

it('binds defaults and uniqueness to the reviewed table while keeping literal values out of approval and export',async()=>{
  for(const mode of ['success','remove-unique','default-change','drop-constraint','tamper','readback']){
    const h=startup();
    h.definition.columns[0].defaultValue={kind:'text',value:"示例's; SELECT 2 --"};
    h.definition.indexes.push({name:'ux_pair',columns:['sku','amount'],unique:true});
    h.definition.uniqueConstraints.push({name:'uq_amount',columns:['amount']});
    const driver=h.adapter.capabilities['sql.schema-create']!;
    h.adapter.capabilities['sql.schema-create']=async(req,signal)=>{
      const result=structuredClone(await driver(req,signal));
      if(mode==='tamper' && result.kind==='missing')result.indexSql[0]=result.indexSql[0].replace('UNIQUE ','');
      if(mode==='readback' && result.kind==='created')result.definition.indexes[0].unique=false;
      return result;
    };
    if(mode==='tamper'){
      expect((await h.run(h.preview)).kind).toBe('error');
      expect(h.writes).toEqual([]);
      continue;
    }
    const {plan,apply}=await h.prepare();
    const [step]=plan.tables[0].steps;
    expect(step.sql).toContain("DEFAULT '示例''s; SELECT 2 --'");
    expect(step.sql).toContain('CONSTRAINT "uq_amount" UNIQUE ("amount")');
    expect(step.sql).toContain('CREATE UNIQUE INDEX main."ux_pair" ON "to_a" ("sku", "amount")');
    h.approve.mockImplementation(async()=>{
      if(mode==='remove-unique')h.definition.indexes[0].unique=false;
      if(mode==='default-change')h.definition.columns[0].defaultValue!.value='other';
      if(mode==='drop-constraint')h.definition.uniqueConstraints=[];
      return true;
    });
    const response=await h.run({...apply,selected:[step.id],confirmTables:['to_a']});
    expect(h.approve).toHaveBeenCalledWith('secret-session',expect.objectContaining({
      action:expect.stringMatching(/1 个唯一索引.*1 个唯一约束.*1 个默认值/)}));
    expect(JSON.stringify(h.approve.mock.calls)).not.toMatch(/示例|SELECT|ux_pair|uq_amount/);
    if(mode==='success'||mode==='readback'){
      if(response.kind!=='report')throw Error('missing report');
      expect(response.report.steps[0].status).toBe(mode==='success'?'applied':'unknown');
      await h.run({action:'export',reportToken:response.report.reportToken});
      expect(h.saved()).not.toMatch(/示例|SELECT|ux_pair|uq_amount|DEFAULT|UNIQUE/);
    }else {
      expect(response.kind).toBe('error');
      expect(h.writes).toEqual([]);
    }
  }
});

it('rejects former definitions, invalid literal kinds, raw expressions and implicit uniqueness',async()=>{
  for(const mode of ['old-index','old-column','old-constraints','raw','bad-kind','bad-unique']){
    const h=startup();
    const c=h.definition.columns[0];
    h.definition.indexes.push({name:'ux_pair',columns:['sku','amount'],unique:true});
    if(mode==='old-index')Reflect.deleteProperty(h.definition.indexes[0],'unique');
    if(mode==='old-column')Reflect.deleteProperty(c,'defaultValue');
    if(mode==='old-constraints')Reflect.deleteProperty(h.definition,'uniqueConstraints');
    if(mode==='raw')h.definition.columns[1].defaultValue={kind:'number',value:'0); SELECT 1'};
    if(mode==='bad-kind')c.defaultValue={kind:'expression',value:'random()'} as never;
    if(mode==='bad-unique')Object.assign(h.definition.indexes[0],{unique:1});
    expect((await h.run(h.preview)).kind).toBe('error');
    expect(h.approve).not.toHaveBeenCalled();
    expect(h.writes).toEqual([]);
  }
});

it('rejects index collisions between selected tables before any prompt or write',async()=>{
  for(const name of ['ix_amount','TO_B']){
    const h=startup();
    h.definition.indexes.push({name,columns:['amount'],unique:true});
    if(name==='TO_B'){
      const driver=h.adapter.capabilities['sql.schema-create']!;
      h.adapter.capabilities['sql.schema-create']=async(req,signal)=>{
        if(req.table.endsWith('_a'))return driver(req,signal);
        const result=await driver(req,signal);
        if(result.kind==='source')return {...result,definition:{...result.definition,indexes:[]}};
        if(result.kind==='missing')return {...result,indexSql:[]};
        return result;
      };
    }
    const {apply}=await h.prepare();
    expect(await h.run(apply)).toMatchObject({kind:'error'});
    expect(h.approve).not.toHaveBeenCalled();
    expect(h.writes).toEqual([]);
  }
});

it('requires a current definition and rejects forged or incomplete index statements',async()=>{
  for(const mode of ['old','no-index-sql','swapped','inject','duplicate','bad-key','extra','descending','changed','readback']){
    const h=startup();
    h.definition.indexes.push({name:'ix_a',columns:['amount','sku'],unique:false},{name:'ix_b',columns:['sku'],unique:false});
    if(mode==='bad-key')h.definition.indexes[0].columns=['absent'];
    if(mode==='duplicate')h.definition.indexes[0].columns=['sku','sku'];
    if(mode==='extra')Object.assign(h.definition.indexes[0],{where:'true'});
    if(mode==='descending')h.definition.indexes.reverse();
    const driver=h.adapter.capabilities['sql.schema-create']!;
    h.adapter.capabilities['sql.schema-create']=async(req,signal)=>{
      const result=structuredClone(await driver(req,signal));
      if(mode==='old' && result.kind==='source')Reflect.deleteProperty(result.definition,'indexes');
      if(result.kind==='missing'){
        if(mode==='no-index-sql')Reflect.deleteProperty(result,'indexSql');
        if(mode==='swapped')result.indexSql.reverse();
        if(mode==='inject')result.indexSql[0]+='; DROP TABLE x';
      }
      if(mode==='readback' && result.kind==='created')result.definition.indexes[0].columns.reverse();
      return result;
    };
    if(mode==='changed'||mode==='readback'){
      const {apply}=await h.prepare();
      if(mode==='changed')h.approve.mockImplementation(async()=>{h.definition.indexes[0].columns.reverse();return true;});
      const out=await h.run({...apply,selected:apply.selected.slice(0,1),confirmTables:['to_a']});
      if(mode==='readback'){
        expect(out).toMatchObject({kind:'report',report:{steps:[{status:'unknown'}]}});
        expect(h.writes).toEqual(['to_a']);
        continue;
      }
      expect(out.kind).toBe('error');
    }else expect((await h.run(h.preview)).kind,mode).toBe('error');
    expect(h.writes,mode).toEqual([]);
  }
});

it('refuses missing mode, malformed proofs, extra SQL, lossy definitions and missing connector methods',async()=>{
  const h=startup();
  const {mode,...pair}=h.preview.pairs[0];
  for (const input of [pair,{mode:'auto',...pair},{mode,...pair,sql:'override'}]) {
    expect((await h.run({...h.preview,pairs:[input]} as never)).kind).toBe('error');
  }
  h.options.tamper=true;
  expect((await h.run(h.preview)).kind).toBe('error');
  h.options.tamper=false;
  h.options.failSource=true;
  const error=await h.run(h.preview);
  expect(error.kind).toBe('error');
  expect(JSON.stringify(error)).not.toContain('private');
  h.options.failSource=false;
  h.definition.columns[0].type='TEXT DEFAULT 0';
  expect((await h.run(h.preview)).kind).toBe('error');
  h.adapter.capabilities['sql.schema-create']=undefined;
  expect((await h.run(h.preview)).kind).toBe('error');
  expect(h.writes).toEqual([]);
});

it('preflights all selected sources and missing targets after all prompts',async()=>{
  for(const what of ['occupied','revision','rebound','readonly','denied','expired']){
    const h=startup();
    const {plan,apply}=await h.prepare();
    h.approve.mockImplementation(async(_id,{table})=>{
      if(table!=='to_b')return true;
      if(what==='expired')vi.spyOn(Date,'now').mockReturnValue(plan.expiresAt+1);
      if(what==='occupied')h.occupied.add(table);
      if(what==='revision')h.options.revision='8';
      if(what==='rebound')h.options.namespace='3';
      if(what==='readonly')h.session.config.readOnly=true;
      return what!=='denied';
    });
    try {
      expect((await h.run(apply)).kind,what).toBe('error');
      expect(h.writes,what).toEqual([]);
      expect((await h.run(apply)).kind).toBe('error');
    } finally {vi.restoreAllMocks();}
  }
});

it('does not retry or continue after a lost acknowledgement or invalid readback',async()=>{
  for (const key of ['mismatch','lost'] as const){
    const h=startup();
    const {apply}=await h.prepare();
    h.options[key]=true;
    const out=await h.run(apply);
    expect(out).toMatchObject({kind:'report',report:{steps:[{status:'unknown'},{status:'not-run'}]}});
    expect(JSON.stringify(out)).not.toContain('private');
    expect(h.writes).toEqual(['to_a']);
  }
});

it('protects the SQLite file and main database even when the caller uses a different alias',async()=>{
  for(const [protectedName,requested] of [['shop','main'],['main','shop']]){
    const h=startup();
    h.session.config.env='local';
    h.session.config.productionDatabases=[protectedName];
    for(const pair of h.preview.pairs)pair.target.database=requested;
    const {plan,apply}=await h.prepare();
    expect(plan.production).toBe(true);
    h.approve.mockResolvedValue(false);
    expect((await h.run(apply)).kind).toBe('error');
    expect(h.approve).toHaveBeenCalledWith('secret-session',expect.objectContaining({database:protectedName}));
    expect(h.writes).toEqual([]);
  }
});

it('propagates cancellation to the active driver and never attempts the next table',async()=>{
  const h=startup();
  const original=h.adapter.capabilities['sql.schema-create']!;
  let interrupted=false;
  h.adapter.capabilities['sql.schema-create']=async(req,signal)=>{
    if(req.action==='create'){
      expect(await h.run({action:'cancel',requestId:'apply'})).toEqual({kind:'cancel',accepted:true});
      interrupted=signal.aborted;
      signal.throwIfAborted();
    }
    return original(req,signal);
  };
  const {apply}=await h.prepare();
  const response=await h.run(apply);
  expect(interrupted).toBe(true);
  expect(h.writes).toEqual([]);
  expect(response).toMatchObject({kind:'report',report:{steps:[{status:'unknown'},{status:'not-run'}]}});
});

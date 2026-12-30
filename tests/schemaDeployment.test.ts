import {EventEmitter} from 'node:events';
import type {WebContents} from 'electron';
import {expect,it,vi} from 'vitest';
import type {SchemaInspection,SchemaStep,SqlSchemaSession} from '../sdk/adapter';
import type {SchemaDeploymentRequest} from '../src/shared/types/schemaDeployment';
import {SchemaDeployments} from '../plugins/workbenches/data/src/main/ipc/schemaDeployment';
import {quoteIdent,qualifyTable} from '../src/shared/utils/sqlUtils';

const windowOwner=()=>Object.assign(new EventEmitter(),{isDestroyed:()=>false}) as unknown as WebContents;
function fixture(engine:'postgresql'|'mysql'|'sqlite'='postgresql') {
  const owner=windowOwner();
  const scope={connectionId:'private-id',database:'private_db',schema:engine==='postgresql'?'audit':undefined};
  const pairs=[{mode:'alter' as const,source:{...scope,table:'ref'},target:{...scope,table:'dest'}}];
  const config={type:engine,readOnly:false,env:'local'};
  const session={config};
  const col=(name:string)=>({name,type:engine==='mysql'?'int':'integer',primaryKey:false,nullable:true,defaultValue:null});
  const snap=(source:boolean):SchemaInspection=>({
    identity:(source?'a':'b').repeat(64),revision:'0'.repeat(64),
    structure:{...scope,table:source?'ref':'dest',ddl:'private metadata',foreignKeys:[],
      columns:(source?['id','x','y']:['id']).map(col),
      indexes:source?[{name:'ix',columns:['y','id'],unique:false}]:[]},
    addableColumns:['x','y'],addableIndexes:['ix'],
  });
  const source=snap(true);
  let target=snap(false);
  const opt={drift:false,afterCommit:false,brokenReply:false,failAt:0,after:async()=>{}};
  let count=0;
  const approve=vi.fn(async()=>config.env==='prod');
  const capability:SqlSchemaSession=async(req,work)=>{
    const before=structuredClone(target);
    const q=(s:string)=>quoteIdent(s,engine);
    const table=qualifyTable(req.table,engine,req.database,req.schema);
    const prefix=engine==='sqlite'?'main.':'';
    try {
      await work({
        inspect:async()=>req.table==='ref'?source:target,
        statement:(op:SchemaStep)=>req.write && opt.drift?'unexpected SQL':op.kind==='column'?
          'ALTER TABLE '+prefix+table+' ADD COLUMN '+q(op.name)+' '+op.type:
          'CREATE INDEX '+prefix+q(op.name)+' ON '+table+' ('+op.columns.map(q).join(', ')+')',
        execute:async op=>{
          expect(req.write).toBe(true);
          if (++count===opt.failAt) throw Error('private driver message with password');
          target.revision=String(count).repeat(64);
          if (op.kind==='column') target.structure.columns.push(col(op.name));
          else target.structure.indexes.push({name:op.name,columns:op.columns,unique:false});
          if (opt.brokenReply) target.structure.columns[0].nullable=false;
          await opt.after();
        },
      });
    } catch(e) {
      if (engine!=='mysql') target=before;
      throw e;
    }
    if (req.write && opt.afterCommit) throw Error('private driver message with password');
  };
  const adapter={capabilities:{'sql.schema-session':capability as SqlSchemaSession|undefined}};
  const registry={getSession:()=>session,getSqlAdapter:()=>adapter};
  let json='';
  const host=new SchemaDeployments(registry as never,approve,async read=>{json=read();return true;});
  const run=(req:SchemaDeploymentRequest,sender=owner,epoch=1)=>host.run(sender,req,epoch,()=>{});
  const preview={action:'preview',requestId:'preview',pairs} as const;
  async function plan() {
    const res=await run(preview);
    if (res.kind!=='preview') throw Error(JSON.stringify(res));
    const steps=res.plan.tables[0].steps;
    const apply={action:'apply' as const,requestId:'apply',selected:steps.map(s=>s.id),confirmTables:['dest'],token:res.plan.token};
    return {steps,plan:res.plan,apply};
  }
  return {run,preview,plan,opt,config,adapter,registry,approve,owner,source,json:()=>json,count:()=>count};
}

it('uses exact ordered dependencies, immutable host operations and one-shot window approvals',async()=>{
  const h=fixture();
  const {steps,apply}=await h.plan();
  expect(steps.map(s=>s.dependsOn)).toEqual([[],[steps[0].id],[steps[1].id]]);
  expect(steps[2].sql).toBe('CREATE INDEX "ix" ON "audit"."dest" ("y", "id")');
  expect((await h.run(apply,windowOwner())).kind).toBe('error');
  expect((await h.run(apply,h.owner,2)).kind).toBe('error');
  expect((await h.run({...apply,selected:apply.selected.slice(1)})).kind).toBe('error');
  expect((await h.run(apply)).kind).toBe('error');
  for (const patch of [{confirmTables:['ref']},{sql:'unsafe'},{selected:[]},{selected:['x']}]) {
    expect((await h.run({...(await h.plan()).apply,...patch})).kind).toBe('error');
  }
  expect(h.count()).toBe(0);
  const next=await h.plan();
  expect(await h.run({...next.apply,selected:[next.steps[0].id]})).toMatchObject({kind:'report',report:{
    steps:[{name:'x',status:'applied'}]}});
  expect(h.count()).toBe(1);
});

it('rejects a mixed batch when a new table would occupy a selected index name',async()=>{
  const h=fixture('sqlite');
  const {source,target}=h.preview.pairs[0];
  Object.assign(h.adapter.capabilities,{'sql.schema-create':async(req:{action:string})=>req.action==='source' ?
    {kind:'source',identity:'c'.repeat(64),revision:'e'.repeat(64),
      definition:{columns:[{name:'id',type:'INTEGER',nullable:true,defaultValue:null}],primaryKey:[],indexes:[],uniqueConstraints:[],foreignKeys:[]}} :
    {kind:'missing',identity:'d'.repeat(64),sql:'CREATE TABLE main."IX" ("id" INTEGER)',indexSql:[]}});
  const result=await h.run({...h.preview,pairs:[...h.preview.pairs,
    {mode:'create',source:{...source,table:'second'},target:{...target,table:'IX'}}]});
  if(result.kind!=='preview')throw Error('missing mixed plan');
  const {tables,token}=result.plan;
  const res=await h.run({action:'apply',requestId:'mixed',token,selected:tables.flatMap(t=>t.steps.map(s=>s.id)),
    confirmTables:['dest','IX']});
  expect(res).toMatchObject({kind:'error',message:expect.stringContaining('名称冲突')});
  expect(h.approve).not.toHaveBeenCalled();
  expect(h.count()).toBe(0);
});

it('refuses unsupported scopes, read-only targets and incomplete capabilities',async()=>{
  const h=fixture();
  const p=h.preview.pairs[0];
  for (const pairs of [[],Array(9).fill(p),[p,p],[{source:p.source,target:p.source}],
    [{...p,target:{...p.target,sql:'unsafe'}}],[{...p,target:{...p.target,schema:undefined}}]]) {
    expect((await h.run({...h.preview,pairs})).kind).toBe('error');
  }
  h.config.readOnly=true;
  expect((await h.run(h.preview)).kind).toBe('error');
  h.config.readOnly=false;
  h.adapter.capabilities['sql.schema-session']=undefined;
  expect((await h.run(h.preview)).kind).toBe('error');
  h.adapter.capabilities['sql.schema-session']=async()=>{};
  expect((await h.run(h.preview)).kind).toBe('error');
});

it('does not allow a suffix behind an unsupported type or indexes on unavailable fields',async()=>{
  const h=fixture();
  h.source.structure.columns[1].type='integer; DROP TABLE dest';
  const {plan,steps}=await h.plan();
  expect(steps).toEqual([]);
  expect(plan.tables[0].blocked).toHaveLength(3);
  expect(JSON.stringify(plan)).not.toMatch(/DROP|private/);
});

it('invalidates navigated, expired, reconnected, changed and unapproved previews',async()=>{
  const h=fixture();
  let next=await h.plan();
  h.owner.emit('did-navigate');
  expect((await h.run(next.apply)).kind).toBe('error');
  next=await h.plan();
  const now=vi.spyOn(Date,'now').mockReturnValue(next.plan.expiresAt);
  try { expect((await h.run(next.apply)).kind).toBe('error'); } finally { now.mockRestore(); }
  next=await h.plan();
  h.source.revision='d'.repeat(64);
  expect((await h.run(next.apply)).kind).toBe('error');
  next=await h.plan();
  h.config.env='prod';
  expect((await h.run(next.apply)).kind).toBe('error');
  h.approve.mockResolvedValueOnce(false);
  next=await h.plan();
  expect(next.plan.production).toBe(true);
  expect((await h.run(next.apply)).kind).toBe('error');
  next=await h.plan();
  h.registry.getSession=()=>({config:h.config});
  expect((await h.run(next.apply)).kind).toBe('error');
  expect(h.count()).toBe(0);
});

it.each(['mysql','postgresql','sqlite'] as const)('stops on error, exports only the verified outcome for %s',async engine=>{
  const h=fixture(engine);
  const {apply}=await h.plan();
  h.opt.failAt=2;
  const res=await h.run(apply);
  if (res.kind!=='report') throw Error(JSON.stringify(res));
  expect(res.report.steps.map(r=>r.status)).toEqual(engine==='mysql'?
    ['applied','unknown','not-run']:['rolled-back','failed','not-run']);
  const request={action:'export',reportToken:res.report.reportToken} as const;
  expect((await h.run(request,windowOwner())).kind).toBe('error');
  expect(await h.run(request)).toEqual({kind:'export',saved:true});
  expect(JSON.parse(h.json()).steps).toEqual(res.report.steps);
  expect(h.json()).not.toMatch(/private|ALTER|password|reportToken|audit/);
  h.owner.emit('destroyed');
  expect((await h.run(request)).kind).toBe('error');
});

it('refuses changed SQL, rejects collateral damage and never assumes a lost commit succeeded',async()=>{
  for (const key of ['drift','brokenReply','afterCommit'] as const) {
    const h=fixture();
    h.opt[key]=true;
    const res=await h.run((await h.plan()).apply);
    if (res.kind!=='report') throw Error(JSON.stringify(res));
    expect(res.report.steps.map(r=>r.status)).toEqual(key==='afterCommit'?Array(3).fill('unknown'):
      [key==='drift'?'not-run':'failed','not-run','not-run']);
    expect(h.count()).toBe(key==='drift'?0:key==='brokenReply'?1:3);
  }
});

it.each(['mysql','postgresql'] as const)('cancels at a verified step boundary on %s',async engine=>{
  const h=fixture(engine);
  const {apply}=await h.plan();
  const cancel={action:'cancel',requestId:'apply'} as const;
  h.opt.after=async()=>{
    expect(await h.run(cancel,windowOwner())).toEqual({kind:'cancel',accepted:false});
    expect(await h.run(cancel)).toEqual({kind:'cancel',accepted:true});
  };
  const res=await h.run(apply);
  if (res.kind!=='report') throw Error(JSON.stringify(res));
  expect(res.report.steps.map(s=>s.status)).toEqual([engine==='mysql'?'applied':'rolled-back','not-run','not-run']);
  expect(await h.run(cancel)).toEqual({kind:'cancel',accepted:false});
});

import {EventEmitter} from 'node:events';
import {expect,it,vi} from 'vitest';
import type {WebContents} from 'electron';
import type {CreateDefinition,SqlSchemaCreate} from '../sdk/adapter';
import type {SchemaDeploymentRequest} from '../src/shared/types/schemaDeployment';
import {SchemaDeployments} from '../src/main/ipc/schemaDeployment';

function startup() {
  const owner=Object.assign(new EventEmitter(),{isDestroyed:()=>false}) as unknown as WebContents;
  const scope={database:'shop',connectionId:'secret-session'};
  const pairs=['a','b'].map(n=>({mode:'create' as const,source:{...scope,table:'from_'+n},target:{...scope,table:'to_'+n}}));
  const definition:CreateDefinition={columns:[{name:'sku',type:'TEXT',nullable:false},
    {name:'amount',type:'INTEGER',nullable:true}],primaryKey:['sku']};
  const options={tamper:false,lost:false,revision:'9',namespace:'1',mismatch:false,deny:'',failSource:false};
  const occupied=new Set<string>(),writes:string[]=[];
  const driver:SqlSchemaCreate=async req=>{
    const suffix=req.table.at(-1)!;
    if(req.action==='source') {
      if(options.failSource)throw Error('private table comment and credentials');
      return {kind:'source',identity:suffix.repeat(64),revision:options.revision.repeat(64),definition};
    }
    const sql='CREATE TABLE main."'+req.table+'" ("sku" TEXT NOT NULL, "amount" INTEGER, PRIMARY KEY ("sku"))';
    const identity=options.namespace+suffix.repeat(63);
    if(occupied.has(req.table))throw Error('private name');
    if(req.action==='probe')return {kind:'missing',identity,sql:options.tamper?sql+'; SELECT 1':sql};
    expect(req.expected).toBe(identity);
    expect(req.sql).toBe(sql);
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
  return {run,prepare,preview,options,occupied,writes,approve,definition,session,adapter,saved:()=>saved};
}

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

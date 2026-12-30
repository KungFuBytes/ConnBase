import {EventEmitter} from 'node:events';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {WebContents} from 'electron';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import type {SqlBatch,SqlVerifiedAppend} from '../sdk/adapter';
import {CsvImports} from '../plugins/workbenches/data/src/main/io/csvImports';
import type {CsvStreamRequest,ImportMapping} from '../src/shared/types/workspace';
import {checkCsvMapping} from '../plugins/workbenches/data/src/shared/utils/importMapping';

let dir:string, file:string;
const rows=(n=259)=>'id,text\n'+Array.from({length:n},(_,i)=>(i+1)+',0'+i).join('\n');
beforeEach(async()=>{dir=await mkdtemp(join(tmpdir(),'cb-stream-check-'));file=join(dir,'data.csv');await writeFile(file,rows());});
afterEach(async()=>{await rm(dir,{recursive:true,force:true,maxRetries:4});});
const owner=()=>Object.assign(new EventEmitter(),{isDestroyed:()=>false}) as unknown as WebContents;
const route={connectionId:'c',dbType:'mysql',database:'shop',tableOrCollection:'items',format:'csv'} as const;
const mapping:ImportMapping[]=[{source:'id',target:'id',conversion:'integer'},{source:'text',target:'name',conversion:'preserve'}];
const columns=['id','name'].map((name,i)=>({name,type:i?'TEXT':'INT',nullable:i===1,defaultValue:null,autoIncrement:false,primaryKey:i===0}));
function setup(){
  const effects:SqlBatch=[];
  const calls:number[]=[];
  const pushed=vi.fn(async (_batch:SqlBatch)=>{});
  const append=vi.fn<SqlVerifiedAppend>(async({keys,fields},produce)=>{
    expect(keys).toEqual(['id']);
    expect(fields).toEqual(['id','name']);
    const pending:SqlBatch=[];
    await produce(async batch=>{calls.push(batch.length);await pushed(batch);pending.push(...batch);});
    effects.push(...pending);
  });
  const structure={columns:structuredClone(columns),database:'shop',table:'items',foreignKeys:[],indexes:[],ddl:'fixture'};
  const adapter={getTableStructure:async()=>structure,capabilities:{'sql.verified-append':append}};
  const config={id:'c',type:'mysql',readOnly:false,database:'shop',env:'test'};
  const session={adapter,config};
  const registry={getSession:()=>session,getSqlAdapter:()=>adapter};
  const origin=owner();
  const pick=vi.fn(async()=>[file]);
  const approve=vi.fn(async()=>{});
  const service=new CsvImports(registry as never,pick,approve);
  const abort=new AbortController();
  const progress=vi.fn();
  const guard=vi.fn();
  const run=(req:CsvStreamRequest,actor=origin,epoch=1)=>service.run(actor,req,{signal:abort.signal,progress},epoch,guard);
  const preview=async()=>{
    const result=await run({...route,action:'preview',requestId:randomUUID()});
    expect(result.success,result.error).toBe(true);
    expect(result.filePath).toBe('data.csv');
    return result.preview!;
  };
  const apply=(token:string)=>({...route,requestId:randomUUID(),action:'apply' as const,mapping,token});
  return {effects,append,pushed,guard,structure,registry,abort,approve,progress,run,preview,apply,calls,origin,config,pick};
}
it('verifies all rows before one approval and one transaction, then consumes the preview',async()=>{
  const f=setup();
  const {token,total,sample}=await f.preview();
  expect(total).toBe(259);
  expect(sample.length).toBeLessThanOrEqual(5);
  expect(sample[0]).toEqual({position:2,values:{id:'1',text:'00'}});
  expect(f.approve).not.toHaveBeenCalled();
  const reply=await f.run(f.apply(token));
  expect(reply).toMatchObject({success:true,importedCount:259});
  expect(f.calls.reduce((a,b)=>a+b)).toBe(total);
  expect(Math.max(...f.calls)).toBeLessThanOrEqual(128);
  expect(f.effects.at(-1)).toEqual({id:259,name:'0258'});
  expect(f.approve).toHaveBeenCalledWith({connectionId:'c',database:'shop',table:'items'},259);
  expect(f.progress).toHaveBeenLastCalledWith('commit',259,259);
  expect((await f.run(f.apply(token))).success).toBe(false);
  expect(f.append).toHaveBeenCalledOnce();
  expect(f.origin.listenerCount('destroyed')).toBe(0);
});
it('does not accept arbitrary paths, a partial key, blank key, or conditional omissions',async()=>{
  const f=setup();
  const bad={...route,action:'preview',requestId:randomUUID(),filePath:file};
  expect((await f.run(bad as CsvStreamRequest)).success).toBe(false);
  expect(f.pick).not.toHaveBeenCalled();
  for(const patch of [{target:null},{conversion:'empty-default'}])
    expect(()=>checkCsvMapping([{...mapping[0],...patch},mapping[1]] as ImportMapping[],['id','text'],columns)).toThrow();
  await writeFile(file,rows()+'\n  ,late');
  const {token}=await f.preview();
  const req=f.apply(token);
  const denied=await f.run({...req,mapping:[{...mapping[0],conversion:'text'},mapping[1]]});
  expect(denied).toMatchObject({success:false,canRemap:true,error:expect.stringContaining('261')});
  expect(f.approve).not.toHaveBeenCalled();
  expect(f.append).not.toHaveBeenCalled();
  expect(await f.run({...route,action:'discard',token,requestId:randomUUID()})).toMatchObject({success:true});
  expect((await f.run(req)).success).toBe(false);
});
it('permits corrected mappings, but never extends the ten-minute grant or accepts parallel use',async()=>{
  vi.useFakeTimers({toFake:['Date','setTimeout','clearTimeout']});
  try {
    const f=setup();
    const {token}=await f.preview();
    vi.advanceTimersByTime(9*60_000);
    const wrong=[mapping[0],{...mapping[1],conversion:'empty-default' as const}];
    expect(await f.run({...f.apply(token),mapping:wrong})).toMatchObject({success:false,canRemap:true});
    vi.advanceTimersByTime(60_001);
    expect((await f.run(f.apply(token))).success).toBe(false);
    expect(f.approve).not.toHaveBeenCalled();
    const second=(await f.preview()).token;
    expect((await f.run({...f.apply(second),mapping:wrong})).canRemap).toBe(true);
    const pending=f.run(f.apply(second));
    expect((await f.run(f.apply(second))).success).toBe(false);
    expect((await pending).success).toBe(true);
    expect(f.append).toHaveBeenCalledOnce();
  } finally {vi.useRealTimers();}
});
it('prevents window, table, epoch, structure, session and source swaps',async()=>{
  for (const scenario of ['window','navigate','table','epoch','structure','session','file','readonly']){
    const f=setup();
    const {token}=await f.preview();
    const req:CsvStreamRequest=f.apply(token);
    if(scenario==='navigate') f.origin.emit('did-navigate');
    if(scenario==='table') req.tableOrCollection='different';
    if(scenario==='structure') f.structure.columns[1].type='blob';
    if(scenario==='session') {const old=f.registry.getSession();f.registry.getSession=()=>({...old});}
    if(scenario==='readonly') f.config.readOnly=true;
    if(scenario==='file') await writeFile(file,rows().replace('1,00','1,99'));
    const res=await f.run(req,scenario==='window'?owner():f.origin,scenario==='epoch'?2:1);
    expect(res.success,scenario).toBe(false);
    expect(f.approve).not.toHaveBeenCalled();
    expect(f.append).not.toHaveBeenCalled();
    f.origin.emit('destroyed');
  }
});
it('rejects a SQLite label unrelated to the active file before opening the picker',async()=>{
  const f=setup();
  Object.assign(f.config,{type:'sqlite',database:undefined});
  const catalog=vi.fn(async()=>({kind:'names',names:['active.db']}));
  Object.assign(f.registry.getSqlAdapter().capabilities,{'sql.catalog-search':catalog});
  const reply=await f.run({...route,dbType:'sqlite',database:'unrelated.db',action:'preview',requestId:randomUUID()});
  expect(reply.error).toContain('目标表已变化');
  expect(catalog).toHaveBeenCalledOnce();
  expect(f.pick).not.toHaveBeenCalled();
});
it('cancels, rolls back on final digest mismatch and masks driver errors',async()=>{
  for(const scenario of ['cancel','rewrite','fail','deny','lost']){
    await writeFile(file,rows());
    const f=setup();
    const {token}=await f.preview();
    if(scenario==='cancel') f.pushed.mockImplementationOnce(async()=>f.abort.abort());
    if(scenario==='fail') f.pushed.mockImplementation(async()=>{if(f.calls.length===3)throw Error('secret detail');});
    if(scenario==='rewrite') f.approve.mockImplementationOnce(async()=>writeFile(file,rows().replace('259,0258','259,0000')));
    if(scenario==='deny') f.approve.mockRejectedValueOnce(Error('secret detail'));
    if(scenario==='lost') f.append.mockImplementationOnce(async(_,produce)=>{
      await produce(async()=>{});throw Error('secret detail');
    });
    const res=await f.run(f.apply(token));
    expect(res.success,scenario).toBe(false);
    expect(JSON.stringify(res)).not.toContain('secret detail');
    if(scenario==='cancel') expect(res.canceled).toBe(true);
    if(scenario==='deny') expect(f.append).not.toHaveBeenCalled();
    if(scenario==='fail') expect(res.error).toContain('260');
    if(scenario==='lost') expect(res.error).toContain('提交结果未知');
    expect(f.effects).toEqual([]);
    expect((await f.run(f.apply(token))).success).toBe(false);
  }
});

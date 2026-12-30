import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSheet } from 'read-excel-file/universal-single-thread';
import type { WebContents } from 'electron';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SqlVerifiedMerge } from '../sdk/adapter';
import { CsvImports } from '../plugins/workbenches/data/src/main/io/csvImports';
import { AppStore } from '../src/main/storage/appStore';
import { testCrypto } from './fixtures/testCrypto';
import type { CsvStreamRequest, ImportMapping } from '../src/shared/types/workspace';

vi.mock('../plugins/workbenches/data/src/main/io/importKeys', () => ({
  tableUniqueKeys: async () => ({ options: [{ index:'by_sku', fields:['sku'] }], stamp:'structure' }),
}));
const base = { connectionId:'c', database:'shop', tableOrCollection:'items', dbType:'mysql', format:'csv' } as const;
const action = { ...base, action:'review-preview', requestId:randomUUID() } as const;
const mapping:ImportMapping[] = [
  { source:'sku', target:'sku', conversion:'preserve' }, { source:'price', target:'price', conversion:'integer' },
];
const who = () => Object.assign(new EventEmitter(), { isDestroyed:()=>false }) as unknown as WebContents;
let dir:string, file:string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(),'csv-review-test-'));
  file = join(dir,'items.csv');
  await writeFile(file,'sku,price\n0001,23\n0002,40');
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(dir,{recursive:true,force:true,maxRetries:4});
});

function fixture(store?:AppStore) {
  const owner=who(), controller=new AbortController(), progress=vi.fn(), approve=vi.fn(async()=>{});
  const db=[{ id:31,sku:'0001',price:17 },{ id:32,sku:'0002',price:40 }];
  const config={ type:'mysql', readOnly:false, env:'test', productionDatabases:[] as string[] };
  const session={config};
  const info={database:'shop',table:'items',columns:['id','sku','price'].map((name,i)=>({
    name,type:i===1?'text':'int',primaryKey:!i,nullable:false,autoIncrement:false,defaultValue:null,
  })),indexes:[],foreignKeys:[]};
  const answer=(rows:unknown[])=>({hasError:false,results:[{rowCount:rows.length,rows}]});
  let generation:number|null=17;
  const query=vi.fn(async(sql:string,args:string[],_db:string,signal:AbortSignal)=>{
    if(sql.includes('object_stamp')) return answer(generation?[{object_stamp:generation}]:[]);
    expect(signal).toBe(controller.signal);
    return answer(args.flatMap((arg,i)=>db.filter(row=>row.sku===arg).map(row=>({...row,cb_slot:i}))));
  });
  const merge=vi.fn<SqlVerifiedMerge>(async(req,produce,observe,signal)=>{
    expect(signal).toBe(controller.signal);
    expect(req).toMatchObject({keys:['id'],fields:['id','sku','price'],mode:'update',preview:false});
    await produce(async batch=>{
      expect(batch).toEqual([{id:31,sku:'0001',price:23}]);
      await observe([{action:'update',before:{...db[0]}}]);
    });
  });
  const adapter={getTableStructure:async()=>info,executeQuery:async()=>answer([{revokes_enabled:0}]),
    capabilities:{'sql.bound-query':query,'sql.verified-merge':merge}};
  const registry={getSession:()=>session,getSqlAdapter:()=>adapter};
  const pick=vi.fn(async()=>[file]);
  const save=vi.fn(async():Promise<string|undefined>=>join(dir,'report.xlsx'));
  const service=new CsvImports(registry as never,pick,approve,save,store);
  const run=(req:CsvStreamRequest,actor=owner,epoch=1)=>
    service.run(actor,req,{signal:controller.signal,progress},epoch,()=>{});
  const start=async()=>{
    const result=await run(action);
    expect(result.success,result.error).toBe(true);
    expect(result.filePath).toBe('items.csv');
    expect(result.preview?.uniqueKeys).toEqual([{index:'by_sku',fields:['sku']}]);
    return {...action,action:'compare',token:result.preview!.token,match:{kind:'unique',index:'by_sku'},mapping} as const;
  };
  const compare=async()=>{
    const request=await start();
    const result=await run(request);
    expect(result.success,result.error).toBe(true);
    expect(result.csvReview!.token).not.toBe(request.token);
    expect(result.csvReview).toMatchObject({total:2,counts:{changed:1,unchanged:1},page:1,filter:'all'});
    expect(JSON.stringify(result.csvReview)).not.toContain('"id"');
    return result.csvReview!;
  };
  const update=(token:string)=>({...action,action:'update' as const,token,selection:[{position:2,fields:['price']}]});
  return {owner,controller,progress,approve,db,config,info,query,merge,pick,save,service,run,start,compare,update,
    generation:(value:number|null)=>{generation=value;}};
}

it('globally disqualifies duplicate keys across files and exports file-local line numbers without paths',async()=>{
  const other=join(dir,'second.csv');
  await writeFile(other,'price,sku\ninvalid,0002\n40,0003');
  const f=fixture();
  f.pick.mockResolvedValueOnce([file,other]);
  const result=await f.run(action);
  expect(result.success,result.error).toBe(true);
  expect(f.pick).toHaveBeenCalledWith(true);
  expect(JSON.stringify(result)).not.toContain('csv-review-test');
  expect(result.preview?.csvFiles).toEqual([{name:'items.csv',total:2},{name:'second.csv',total:2}]);
  expect(result.preview?.sample[2]).toMatchObject({csvSource:{file:'second.csv',row:2},values:{sku:'0002'}});
  const report=await f.run({...action,action:'compare',token:result.preview!.token,match:{kind:'unique',index:'by_sku'},mapping});
  expect(report.success,report.error).toBe(true);
  const page=report.csvReview!;
  expect(page.counts).toMatchObject({changed:1,duplicate:2,unmatched:1,unchanged:0});
  expect(page.rows.map(r=>r.csvSource)).toEqual(['items.csv','second.csv'].flatMap(file=>[2,3].map(row=>({file,row}))));
  expect(new Set(page.rows.map(r=>r.position)).size).toBe(4);
  expect(page.rows.map(r=>r.status)).toEqual(['changed','duplicate','duplicate','unmatched']);
  const submit=f.update(page.token);
  expect(await f.run({...submit,action:'export-review',filter:'all'})).toEqual({success:true,exportedCount:4});
  const data=await readSheet(await readFile(join(dir,'report.xlsx')));
  expect(data.map(row=>[row.at(-1),row[0]])).toEqual([
    ['源文件','源行号'],['items.csv','2'],['items.csv','3'],['second.csv','2'],['second.csv','3'],
  ]);
  expect(JSON.stringify(data)).not.toContain('csv-review-test');
  // Even a file with no selected rows can change whether a selected key is unique.
  f.approve.mockImplementationOnce(async()=>{await writeFile(other,'price,sku\n55,0001');});
  expect((await f.run(submit)).success).toBe(false);
  expect(f.approve).toHaveBeenCalledTimes(1);
  expect(f.merge).not.toHaveBeenCalled();
});

it('refuses duplicate files or incompatible headers before comparison and detects edits to an earlier file',async()=>{
  const f=fixture(),other=join(dir,'other.csv');
  f.pick.mockResolvedValueOnce([file,file]);
  expect((await f.run(action)).error).toMatch(/重复|同名/);
  await writeFile(other,'item,price\n0002,10');
  f.pick.mockResolvedValueOnce([file,other]);
  expect((await f.run(action)).error).toMatch(/列名|表头/);
  await writeFile(other,'sku,price\n0003,10');
  f.pick.mockResolvedValueOnce([file,other]);
  const plan=await f.run(action);
  await writeFile(file,'sku,price\n0003,20');
  const report=await f.run({...action,action:'compare',token:plan.preview!.token,match:{kind:'unique',index:'by_sku'},mapping});
  expect(report.success).toBe(false);
  expect(f.approve).not.toHaveBeenCalled();
  expect(f.merge).not.toHaveBeenCalled();
});

it('resumes a saved group with a new owner and a fresh comparison, never an old write grant',async()=>{
  const vault=testCrypto(dir);
  const store=new AppStore(dir,vault);
  store.saveConnection({id:'c',name:'Local',type:'mysql',env:'local',connectorId:'drivers.mysql',connectorSource:'local',
    host:'example.invalid',port:3306,createdAt:'',updatedAt:'',ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
    ssl:{enabled:false,rejectUnauthorized:true}});
  const other=join(dir,'private-name.csv');
  await writeFile(other,'price,sku\n100,0003');
  const f=fixture(store);
  const info={...action,action:'review-task'} as const;
  f.pick.mockResolvedValueOnce([file,other]);
  const preview=(await f.run(action)).preview!;
  const first=await f.run({...action,action:'compare',token:preview.token,match:{kind:'unique',index:'by_sku'},mapping});
  const token=first.csvReview!.token;
  expect((await f.run(info)).csvTask).toBeUndefined();
  const saved=await f.run({...action,action:'save-review',token});
  expect(saved.success,saved.error).toBe(true);
  expect(saved.csvTask).toMatchObject({fileCount:2,total:3});
  expect(await f.run(f.update(token))).toEqual({success:true,importedCount:1});
  f.service.clear();
  const sealed=await readFile(join(dir,'nexusdb-store.json'),'utf8');
  expect(sealed).not.toMatch(/by_sku|csvTasks|items\.csv|private-name/);
  const records=JSON.parse(vault.openWorkspace(sealed)).csvTasks;
  expect(records).toHaveLength(1);
  expect(JSON.stringify(records)).not.toMatch(/items\.csv|private-name|"0001"|"0003"|matchValues|proposed|password|selection|token/);
  const g=fixture(new AppStore(dir,testCrypto(dir)));
  g.db[0].price=23;
  const task=(await g.run(info)).csvTask!;
  expect(task).toEqual(saved.csvTask);
  expect((await g.run({...info,tableOrCollection:'other'})).csvTask).toBeUndefined();
  expect((await g.run(g.update(token))).success).toBe(false);
  const resume={...action,action:'resume-review',revision:task.revision} as const;
  expect((await g.run({...resume,revision:randomUUID()})).success).toBe(false);
  expect(g.pick).not.toHaveBeenCalled();
  g.pick.mockResolvedValueOnce([other,file]);
  const restored=await g.run(resume);
  expect(restored.success,restored.error).toBe(true);
  expect(restored.preview!.mapping.map(item=>item.source)).toEqual(['price','sku']);
  expect(restored.resumeMatch).toEqual({kind:'unique',index:'by_sku'});
  const second=await g.run({...action,action:'compare',mapping:restored.preview!.mapping,
    token:restored.preview!.token,match:restored.resumeMatch!});
  expect(second.csvReview?.counts).toMatchObject({unchanged:2,changed:0,unmatched:1});
  await g.run({...action,action:'discard-review',token:second.csvReview!.token});
  await writeFile(other,'price,sku\n999,0003');
  g.pick.mockResolvedValueOnce([other,file]);
  expect((await g.run(resume)).error).toMatch(/内容|文件/);
  expect(g.approve).not.toHaveBeenCalled();
  expect(g.merge).not.toHaveBeenCalled();
  expect((await g.run({...resume,action:'forget-review',revision:randomUUID()})).success).toBe(false);
  expect((await g.run({...resume,action:'forget-review'})).success).toBe(true);
  expect((await g.run(info)).csvTask).toBeUndefined();
  g.service.clear();
});

it('binds local tasks to their saved connection, checks revision and preserves unreadable workspace data',async()=>{
  const vault=testCrypto(dir),store=new AppStore(dir,vault);
  const cfg={id:'c',name:'Local',type:'mysql',env:'local',connectorId:'drivers.mysql',connectorSource:'local',
    host:'example.invalid',port:3306,createdAt:'',updatedAt:'',ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
    ssl:{enabled:false,rejectUnauthorized:true}} as const;
  store.saveConnection(cfg);
  const f=fixture(store);
  const older=await f.compare(), newer=await f.compare();
  const save={...action,action:'save-review',token:newer.token} as const;
  expect((await f.run({...save,selection:[]} as CsvStreamRequest)).success).toBe(false);
  const result=await f.run(save);
  expect(result.success,result.error).toBe(true);
  expect((await f.run({...save,token:older.token})).success).toBe(false);
  expect((await f.run({...action,action:'review-task'})).csvTask).toEqual(result.csvTask);
  await f.run({...action,action:'discard-review',token:older.token});
  await f.run({...action,action:'discard-review',token:newer.token});
  store.saveConnection({...cfg,host:'other.invalid'});
  const resumed=await f.run({...action,action:'resume-review',revision:result.csvTask!.revision});
  expect(resumed.success).toBe(false);
  expect(resumed.error).toMatch(/连接/);
  const path=join(dir,'nexusdb-store.json');
  const document=JSON.parse(vault.openWorkspace(await readFile(path,'utf8')));
  store.deleteConnection('c');
  expect(JSON.parse(vault.openWorkspace(await readFile(path,'utf8'))).csvTasks).toEqual([]);
  document.csvTasks[0].unsafePath='private';
  const damaged=vault.sealWorkspace(JSON.stringify(document));
  await writeFile(path,damaged);
  expect(()=>new AppStore(dir,testCrypto(dir))).toThrow(/原文件已保留/);
  expect(await readFile(path,'utf8')).toBe(damaged);
  f.service.clear();
});

it('binds the reviewed file and fields to one owner, epoch and one approved transaction',async()=>{
  const f=fixture();
  const page=await f.compare();
  const req=f.update(page.token);
  expect((await f.run(req,who())).success).toBe(false);
  expect((await f.run(req,f.owner,2)).success).toBe(false);
  expect((await f.run({...req,tableOrCollection:'other'})).success).toBe(false);
  expect(f.approve).not.toHaveBeenCalled();
  expect(await f.run(req)).toMatchObject({success:true,importedCount:1});
  expect(f.approve).toHaveBeenCalledWith({connectionId:'c',database:'shop',table:'items'},1,'update');
  expect(f.progress).toHaveBeenLastCalledWith('commit',1,1);
  expect((await f.run(req)).success).toBe(false);
  expect(f.merge).toHaveBeenCalledTimes(1);
  expect(f.owner.listenerCount('destroyed')).toBe(0);
});

it('rejects paths, stale request shapes, partial mappings and attempts to update another cell',async()=>{
  const f=fixture();
  expect((await f.run({...action,path:file} as CsvStreamRequest)).success).toBe(false);
  expect(f.pick).not.toHaveBeenCalled();
  const req=await f.start();
  for(const bad of [[{...mapping[0],target:null},mapping[1]], [{...mapping[0],conversion:'integer' as const},mapping[1]]]) {
    expect(await f.run({...req,mapping:bad})).toMatchObject({success:false,canRemap:true});
  }
  const view=await f.run(req);
  expect(view.success,view.error).toBe(true);
  const update=f.update(view.csvReview!.token);
  expect((await f.run({...update,selection:[{position:2,fields:['sku']}]})).success).toBe(false);
  expect((await f.run(update)).success).toBe(false);
  expect(f.approve).not.toHaveBeenCalled();
  expect(f.merge).not.toHaveBeenCalled();
});
it.each(['readonly','unverified'] as const)('allows browsing but never changing %s targets',async(kind)=>{
  const f=fixture();
  if(kind==='readonly') f.config.readOnly=true;
  else f.generation(null);
  const view=await f.compare();
  expect(view.writeRestriction).toBeTruthy();
  const page=await f.run({...action,action:'page',page:1,filter:'changed',token:view.token});
  expect(page.csvReview?.rows).toHaveLength(1);
  expect(page.csvReview?.writeRestriction).toBeTruthy();
  expect((await f.run(f.update(view.token))).success).toBe(false);
  expect(f.approve).not.toHaveBeenCalled();
  expect(f.merge).not.toHaveBeenCalled();
});
it.each(['file','identity','primary','price','production','lock','cancel'] as const)(
  'rejects %s drift during approval and consumes the token',async(kind)=>{
    const f=fixture();
    const submit=f.update((await f.compare()).token);
    f.approve.mockImplementationOnce(async()=>{
      if(kind==='file') await writeFile(file,'sku,price\n0001,999');
      if(kind==='identity') f.generation(18);
      if(kind==='primary') f.db[0].id=900;
      if(kind==='price') f.db[0].price=20;
      if(kind==='production') f.config.productionDatabases.push('shop');
      if(kind==='lock') f.service.clear();
      if(kind==='cancel') f.controller.abort();
    });
    expect((await f.run(submit)).success).toBe(false);
    expect(f.approve).toHaveBeenCalledOnce();
    expect((await f.run(submit)).success).toBe(false);
    expect(f.merge).not.toHaveBeenCalled();
  });
it('invalidates a preview on lock and destroys a review on navigation or timeout',async()=>{
  vi.useFakeTimers({toFake:['Date','setTimeout','clearTimeout']});
  const f=fixture();
  const pre=await f.start();
  f.service.clear();
  expect((await f.run(pre)).success).toBe(false);
  const first=await f.compare();
  f.owner.emit('did-navigate');
  expect((await f.run(f.update(first.token))).success).toBe(false);
  const second=await f.compare();
  vi.advanceTimersByTime(600_001);
  expect((await f.run(f.update(second.token))).success).toBe(false);
  expect(f.merge).not.toHaveBeenCalled();
});
it('never auto-retries an ambiguous COMMIT or exposes a driver message',async()=>{
  const f=fixture();
  const submit=f.update((await f.compare()).token);
  const fn=f.merge.getMockImplementation()!;
  f.merge.mockImplementationOnce(async(...args)=>{await fn(...args);throw Error('db-secret');});
  const result=await f.run(submit);
  expect(result.error).toContain('提交结果未知');
  expect(result.error).not.toContain('db-secret');
  expect((await f.run(submit)).success).toBe(false);
  expect(f.merge).toHaveBeenCalledOnce();
});
it('keeps the review after save cancellation or invalid extension, exports cached data and refuses to apply a replaced source',async()=>{
  const f=fixture();
  const {token}=await f.compare();
  const request={...action,action:'export-review' as const,token,filter:'changed' as const,selection:f.update(token).selection};
  f.save.mockResolvedValueOnce(undefined).mockResolvedValueOnce(file);
  expect(await f.run(request)).toMatchObject({success:false,canceled:true});
  expect((await f.run(request)).success).toBe(false);
  expect(await readFile(file,'utf8')).toContain('0001,23');
  await writeFile(file,'sku,price\n0001,300');
  expect(await f.run(request)).toMatchObject({success:true,exportedCount:1});
  expect((await readFile(join(dir,'report.xlsx'))).subarray(0,2).toString()).toBe('PK');
  expect((await f.run(f.update(token))).success).toBe(false);
  expect(f.approve).not.toHaveBeenCalled();
});
it('never writes an Excel file after a workspace lock and cannot revive a previous review',async()=>{
  const f=fixture();
  f.config.readOnly=true;
  const {token}=await f.compare();
  const request={...action,action:'export-review' as const,token,filter:'all' as const,selection:[]};
  f.save.mockImplementationOnce(async()=>{f.service.clear();return join(dir,'report.xlsx');});
  expect(await f.run(request)).toMatchObject({success:false,reviewExpired:true});
  await expect(readFile(join(dir,'report.xlsx'))).rejects.toMatchObject({code:'ENOENT'});
  expect((await f.run(request)).success).toBe(false);
});
it('export cancellation leaves the original destination and the review intact',async()=>{
  const f=fixture();
  const {token}=await f.compare();
  const next=join(dir,'report.xlsx');
  await writeFile(next,'original');
  f.progress.mockImplementation((phase:string)=>{if(phase==='export') f.controller.abort();});
  expect(await f.run({...action,action:'export-review',token,filter:'all',selection:[]})).toMatchObject({success:false,canceled:true});
  expect(await readFile(next,'utf8')).toBe('original');
  const result=await f.service.run(f.owner,{...action,action:'page',page:1,filter:'all',token},
    {signal:new AbortController().signal,progress:()=>{}},1,()=>{});
  expect(result.csvReview?.rows.length).toBe(2);
  expect(f.merge).not.toHaveBeenCalled();
  f.service.clear();
});

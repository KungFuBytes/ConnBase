import {EventEmitter} from 'node:events';
import type {WebContents} from 'electron';
import {afterEach,expect,it,vi} from 'vitest';
import type {SqlCatalogSearch,SqlCatalogResult} from '../sdk/adapter';
import type {CatalogRequest} from '../src/shared/types/catalog';
import {CatalogSearch} from '../plugins/workbenches/data/src/main/ipc/catalogSearch';

const owner=()=>Object.assign(new EventEmitter(),{isDestroyed:()=>false}) as unknown as WebContents;
const base={requestId:'unique',connectionId:'test'};
const search={...base,action:'search',database:'orders',type:'any',field:'name',query:'%',offset:0,limit:2} as const;
const item={database:'orders',schema:'sales',name:'50%_完',type:'table' as const};
const resolve={...base,action:'resolve' as const,...item};
const result={kind:'objects' as const,items:[item],hasMore:false};

function fixture(fn:SqlCatalogSearch=async()=>result) {
  const search=vi.fn(fn);
  const adapter={capabilities:{'sql.catalog-search':search}};
  const session={config:{type:'postgresql',database:'orders',readOnly:true},adapter};
  const reg={getSession:()=>session,getSqlAdapter:()=>adapter};
  const service=new CatalogSearch(reg as never);
  const origin=owner();
  const run=(req:CatalogRequest,sender=origin,epoch=3)=>service.run(sender,req,epoch,()=>{});
  return {run,reg,origin,search,session};
}
afterEach(()=>{vi.useRealTimers();});

it('checks the view scope before reading metadata and discards source on reconnect',async()=>{
  const view={...item,type:'view' as const};
  const f=fixture(async()=>({...result,items:[view]}));
  const request={...base,...view,action:'references' as const,includeSource:true};
  const read=vi.fn(async(sql:string)=>{
    const rows=sql.includes('view_definition')?[{source:'protected definition'}]:[];
    return {hasError:false,results:[{sql,rowCount:rows.length,rows}]};
  });
  Object.assign(f.session.adapter.capabilities,{'sql.bound-query':read});
  for (const override of [{includeSource:undefined},{includeSource:1},{type:'table'},{database:'outside'},{sql:'SELECT 1'}]) {
    expect((await f.run({...request,...override} as CatalogRequest)).kind).toBe('error');
  }
  expect(f.search).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  const batch=await f.run({...request,includeSource:false});
  expect(batch.kind).toBe('references');
  expect(batch).not.toHaveProperty('source');
  expect(read).toHaveBeenCalledOnce();
  expect(f.search.mock.calls[0][0]).not.toHaveProperty('includeSource');
  read.mockImplementationOnce(async sql=>{
    f.reg.getSession=()=>({...f.session});
    return {hasError:false,results:[{sql,rowCount:1,rows:[{source:'protected definition'}]}]};
  });
  const stale=await f.run(request);
  expect(stale.kind).toBe('error');
  expect(read).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(stale)).not.toContain('protected definition');
});

it('checks routine bounds and preserves separate overloads without mixing in credentials or definitions',async()=>{
  const f=fixture();
  const req={...base,action:'routines',database:'orders',query:'',limit:2,offset:0} as const;
  const target={database:'orders',schema:'s',type:'function',name:'f',signature:'(integer)'};
  const result={kind:'routines',items:[target,{...target,signature:'(text)'}],hasMore:true};
  const list=vi.fn(async()=>result);
  Object.assign(f.session.adapter.capabilities,{'sql.routines':list});
  for(const bad of [{database:'other'},{limit:101},{offset:-1},{query:'\n'},{sql:'select 1'}]){
    expect(await f.run({...req,...bad})).toMatchObject({kind:'error'});
  }
  expect(list).not.toHaveBeenCalled();
  expect(await f.run(req)).toEqual(result);
  for(const extra of [{},{schema:'\n'},{database:'other'},{password:'hidden'},{definition:'hidden'}]){
    list.mockResolvedValueOnce({...result,items:[target,{...target,...extra}]});
    expect(await f.run(req)).toMatchObject({kind:'error'});
  }
  expect(f.search).not.toHaveBeenCalled();
});

it('keeps catalog names literal, strips connection fields and projects only verified metadata',async()=>{
  const f=fixture(async()=>({...result,items:[{...item,debug:'private path'}]}));
  expect(await f.run(search)).toEqual(result);
  const [request]=f.search.mock.calls[0];
  expect(request).toMatchObject({query:'%',offset:0,limit:2});
  expect(request).not.toHaveProperty('requestId');
  expect(request).not.toHaveProperty('connectionId');
  expect(await f.run(resolve)).toEqual(result);
});

it('rejects injected clauses, cross-database requests and unbounded scans before reaching the driver',async()=>{
  const f=fixture();
  for (const input of [{database:'other'},{schema:'a\nb'},{sql:'SELECT *'},{where:'1=1'},
      {query:'a'.repeat(129)},{field:'column',query:''},{type:'procedure'},
      {offset:-1},{offset:1.1},{offset:1_000_001},{limit:0},{limit:101}]) {
    expect((await f.run({...search,...input} as CatalogRequest)).kind).toBe('error');
  }
  expect((await f.run({...resolve,schema:undefined})).kind).toBe('error');
  expect(f.search).not.toHaveBeenCalled();
});

it('distinguishes no matches, mismatched identities, duplicate columns and permission failures',async()=>{
  const f=fixture();
  const empty:SqlCatalogResult={kind:'objects',hasMore:false,items:[]};
  f.search.mockResolvedValueOnce(empty);
  expect(await f.run(search)).toEqual(empty);
  f.search.mockResolvedValueOnce(empty);
  expect((await f.run(resolve)).kind).toBe('error');
  for (const patch of [{database:'private'},{schema:'audit'},{type:'view' as const},{column:'id'},{name:'other'}]) {
    f.search.mockResolvedValueOnce({...result,items:[{...item,...patch}]});
    expect((await f.run(resolve)).kind).toBe('error');
  }
  f.search.mockResolvedValueOnce({...result,items:[item,item]});
  expect((await f.run(search)).kind).toBe('error');
  f.search.mockResolvedValueOnce({...result,items:[{...item,column:'a'},{...item,column:'a'}]});
  expect((await f.run({...search,field:'column'})).kind).toBe('error');
  f.search.mockRejectedValueOnce(Error('private account and endpoint'));
  expect(await f.run(search)).toMatchObject({kind:'error',message:expect.stringContaining('权限')});
  f.search.mockResolvedValueOnce({kind:'names',names:['private']});
  expect((await f.run({...base,action:'databases'})).kind).toBe('error');
});

it('cancels only the owning request and refuses stale responses after navigation or session change',async()=>{
  let finish!:(r:SqlCatalogResult)=>void;
  const f=fixture(async()=>new Promise<SqlCatalogResult>(r=>{finish=r;}));
  const pending=f.run(search);
  const cancel={action:'cancel' as const,...base};
  expect((await f.run(cancel,owner())).kind).toBe('error');
  expect((await f.run(cancel,f.origin,4)).kind).toBe('error');
  expect((await f.run({...cancel,connectionId:'other'})).kind).toBe('error');
  expect((await f.run(search)).kind).toBe('error');
  expect((await f.run(cancel)).kind).toBe('canceled');
  expect((await pending).kind).toBe('canceled');
  expect(f.search.mock.calls[0][1].aborted).toBe(true);
  finish(result);
  const second=f.run(search);
  f.origin.emit('did-navigate');
  expect((await second).kind).toBe('canceled');
  finish(result);
  const third=f.run(search);
  f.reg.getSession=()=>({...f.session});
  finish(result);
  expect((await third).kind).toBe('error');
  expect(f.origin.listenerCount('destroyed')).toBe(0);
});

it('waits for the canceled search to release its handle before opening a result',async()=>{
  const f=fixture();
  let release!:(result:SqlCatalogResult)=>void;
  f.search.mockImplementationOnce(async()=>new Promise<SqlCatalogResult>(r=>{release=r;}));
  const finding=f.run(search);
  const stopping=f.run({...base,action:'cancel'});
  const opening=f.run({...resolve,requestId:'open'});
  expect(f.search.mock.calls[0][1].aborted).toBe(true);
  expect(f.search).toHaveBeenCalledTimes(1);
  release(result);
  expect(await finding).toEqual({kind:'canceled'});
  expect(await stopping).toEqual({kind:'canceled'});
  expect(await opening).toEqual(result);
  expect(f.search).toHaveBeenCalledTimes(2);
});

it('bounds an unresponsive connector and permits a retry',async()=>{
  vi.useFakeTimers();
  const f=fixture();
  f.search.mockImplementationOnce(async()=>new Promise<never>(()=>{}));
  const pending=f.run(search);
  await vi.advanceTimersByTimeAsync(30_001);
  expect(await pending).toMatchObject({kind:'error',message:expect.stringContaining('超时')});
  expect(await f.run(search)).toEqual(result);
});

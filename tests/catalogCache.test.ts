import {it,afterEach,expect,vi} from 'vitest';
import {structureCacheKey,useAppStore} from '../src/renderer/store/useAppStore';
import type {DatabaseTree,TableStructure} from '../src/shared/types/database';
import type {ConnectionConfig} from '../src/shared/types/connection';
import {createCatalog} from '../src/renderer/components/common/sqlSemantics';

const state=useAppStore.getState;
const initial=state();
const db='shop',id='active',tablename='orders';
const tree=(name:string):DatabaseTree=>({databases:[{name}]});
const structure=(name:string):TableStructure=>({
  database:db,table:tablename,schema:'audit',ddl:'',indexes:[],foreignKeys:[],
  columns:[{name,type:'text',nullable:true,defaultValue:null,primaryKey:false}],
});
const key=structureCacheKey(id,db,tablename,'audit');
function deferred<T>() {
  let resolve!:(value:T)=>void;
  const promise=new Promise<T>(r=>{resolve=r;});
  return {promise,resolve};
}
function fixture(deferCatalog=true) {
  const getSchemaTree=vi.fn(async()=>tree(db));
  const getTableStructure=vi.fn(async()=>structure('original'));
  vi.stubGlobal('window',{nexusApi:{sql:{getSchemaTree,getTableStructure}}});
  useAppStore.setState({
    connections:[{type:'postgresql',name:'test',id,deferCatalog} as ConnectionConfig],
    statuses:{[id]:{connectionId:id,status:'connected'}},pushToast:vi.fn(),
  });
  return {getSchemaTree,getTableStructure};
}
afterEach(()=>{useAppStore.setState(initial,true);vi.unstubAllGlobals();});

it('keeps every part of the cache address distinct',()=>{
  expect(structureCacheKey('a','db::other','t','s')).not.toBe(structureCacheKey('a','db','t','other::s'));
  expect(structureCacheKey('a::b','db','t')).not.toBe(structureCacheKey('a','b::db','t'));
  expect(structureCacheKey('a','db','t')).not.toBe(structureCacheKey('a','db','t',''));
});

it('never turns a deferred refresh into a directory load and never repopulates columns after invalidation',async()=>{
  const f=fixture();
  await state().refreshSchema(id,true,'automatic');
  expect(f.getSchemaTree).not.toHaveBeenCalled();
  const pending=deferred<TableStructure>();
  f.getTableStructure.mockReturnValueOnce(pending.promise);
  const read=state().loadTableStructure(id,db,tablename,'audit');
  await state().refreshSchema(id,true,'automatic');
  pending.resolve(structure('stale'));
  expect(await read).toBeNull();
  expect(state().tableStructures).toEqual({});
  await state().loadTableStructure(id,db,tablename,'audit');
  expect(state().tableStructures[key].columns[0].name).toBe('original');
  await state().refreshSchema(id,false,'automatic');
  expect(state().tableStructures[key]).toBeDefined();
  await state().refreshSchema(id,true,'automatic');
  expect(state().tableStructures).toEqual({});
  expect(f.getSchemaTree).not.toHaveBeenCalled();
  await state().refreshSchema(id);
  expect(f.getSchemaTree).toHaveBeenCalledOnce();
  expect(state().sqlTrees[id]).toEqual(tree(db));
});

it('a late refresh cannot replace a newer result or clear a new session’s loading state',async()=>{
  const f=fixture(false);
  const slow=deferred<DatabaseTree>();
  f.getSchemaTree.mockReturnValueOnce(slow.promise);
  const first=state().refreshSchema(id);
  await state().refreshSchema(id);
  slow.resolve(tree('old'));
  await first;
  expect(state().sqlTrees[id]).toEqual(tree(db));
  const a=deferred<DatabaseTree>(),b=deferred<DatabaseTree>();
  f.getSchemaTree.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
  const old=state().refreshSchema(id);
  state().forgetConnectionSession(id);
  useAppStore.setState({statuses:{[id]:{connectionId:id,status:'connected'}}});
  const current=state().refreshSchema(id);
  a.resolve(tree('wrong'));
  await old;
  expect(state().loadingSchemas[id]).toBe(true);
  expect(state().sqlTrees[id]).toBeUndefined();
  b.resolve(tree('current'));
  await current;
  expect(state().loadingSchemas[id]).toBe(false);
  expect(state().sqlTrees[id]).toEqual(tree('current'));
});

it('keeps the most recent field definition and clears completions even when a DDL refresh fails',async()=>{
  const f=fixture(false);
  const pending=deferred<TableStructure>();
  f.getTableStructure.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(structure('new'));
  const read=()=>state().loadTableStructure(id,db,tablename,'audit',true);
  const old=read();
  await read();
  pending.resolve(structure('stale'));
  expect(await old).toBeNull();
  expect(state().tableStructures[key]).toEqual(structure('new'));
  f.getSchemaTree.mockRejectedValueOnce(Error('offline'));
  await state().refreshSchema(id,true,'automatic');
  expect(state().tableStructures[key]).toBeUndefined();
  expect(state().pushToast).toHaveBeenCalled();
  f.getTableStructure.mockResolvedValueOnce({...structure('foreign'),schema:'public'});
  expect(await read()).toBeNull();
  expect(state().tableStructures[key]).toBeUndefined();
});

it('does not infer a bare PostgreSQL relation from an incomplete search path',()=>{
  const catalog=createCatalog([{name:'logs',schema:'audit',columns:[{name:'trace'}]}],db,true);
  expect(catalog.names).not.toHaveProperty('logs');
  expect(catalog.lookup.has(JSON.stringify(['logs']))).toBe(false);
  expect(catalog.lookup.get(JSON.stringify(['audit','logs']))?.columns).toEqual([{name:'trace'}]);
});

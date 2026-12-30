import { describe, expect, it } from 'vitest';
import type { ConnectionConfig } from '../src/shared/types/connection';
import type { DatabaseTree, SchemaNode } from '../src/shared/types/database';
import { captureCatalog, currentCatalog, destination, validSource } from '../plugins/workbenches/data/src/renderer/components/layout/tableClipboard';

const connection = { id: 'demo', updatedAt: 'r1', env: 'dev', type: 'postgresql', readOnly: true,
  password: 'private-test-value' } as ConnectionConfig;
const schema = (name: string, ...tables: string[]): SchemaNode => ({
  name, tables: tables.map(name => ({name, type:'table'})), views: [],
});
const publicTables = schema('public', 'Items');
const db = (...schemas: SchemaNode[]): DatabaseTree => ({ databases: [{name:'shop', schemas}] });
const target = {connectionId:'demo', database:'shop', table:''};
const selected = {...target,schema:'public',table:'Items'};

describe('对象树表复制', () => {
  it('只保留定位信息，允许只读来源，刷新、重连或配置变化后即失效', () => {
    const tree = db(publicTables);
    const session = {connectionId:'demo',status:'connected' as const, error:'private-test-value'};
    const state = {connections:[connection], statuses:{demo:session}, loadingSchemas:{}, sqlTrees:{demo:tree}};
    const stamp = captureCatalog(connection,session,tree);
    expect(JSON.stringify(stamp)).not.toMatch(/private-test-value|Items|password/);
    expect(validSource(tree,selected,connection.type)).toBe(true);
    expect(currentCatalog(stamp,state)).toBe(true);
    expect(currentCatalog(stamp,{...state,loadingSchemas:{demo:true}})).toBe(false);
    expect(currentCatalog(stamp,{...state,sqlTrees:{demo:structuredClone(tree)}})).toBe(false);
    expect(currentCatalog(stamp,{...state,statuses:{demo:{...session}}})).toBe(false);
    for (const change of [{updatedAt:'r2'}, {readOnly:false}, {env:'prod' as const}, {productionDatabases:['shop']}])
      expect(currentCatalog(stamp,{...state,connections:[{...connection,...change}]})).toBe(false);
  });

  it('明确表优先，库只预选完全同名的表，多 Schema 待选', () => {
    const alt = schema('stage','Items','other');
    const tree = db(publicTables,alt);
    const stage = {...target,schema:'stage'};
    const explicit = {...stage,table:'other'};
    expect(destination(tree,explicit,'postgresql','Items')).toEqual(explicit);
    expect(destination(tree,target,'postgresql','Items')).toEqual(target);
    expect(destination(tree,stage,'postgresql','Items')).toEqual({...stage,table:'Items'});
    expect(destination(tree,stage,'postgresql','items')).toEqual(stage);
    expect(destination(db(publicTables),target,'postgresql','Items')).toEqual(selected);
    expect(destination(db(schema('empty')),target,'postgresql','Items')).toEqual({...target,schema:'empty'});
    const sqlite = {databases:[{name:'shop',tables:publicTables.tables,views:[]}]};
    expect(destination(sqlite,target,'sqlite','Items')).toEqual({...target,table:'Items'});
    expect(destination(sqlite,target,'mysql','missing')).toEqual(target);
  });

  it('拒绝同名歧义、失效地址和未载入的范围，视图不能充当表', () => {
    const tree = db(publicTables);
    const view = {name:'Items',type:'view' as const};
    for (const invalid of [
      {databases:[...tree.databases,...tree.databases]}, db(publicTables,publicTables), db(schema('public','Items','Items')),
      db({...publicTables,views:[view]}),db({...schema('public'),views:[view]}),db(schema('other','Items')),
      db({...publicTables,tables:[{name:'Items',schema:'stage',type:'table'}]}),
    ]) {
      expect(validSource(invalid,selected,'postgresql')).toBe(false);
      expect(destination(invalid,selected,'postgresql','Items')).toBeUndefined();
    }
    expect(destination({databases:[{name:'shop'}]},target,'mysql','Items')).toBeUndefined();
    expect(destination(db(),target,'postgresql','Items')).toBeUndefined();
    expect(destination(db(publicTables,publicTables),target,'postgresql','Items')).toBeUndefined();
  });
});

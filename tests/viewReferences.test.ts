import {expect,it,vi} from 'vitest';
import {assertReadOnlySql} from '../sdk/readOnlySql';
import {sqliteSources,readReferences} from '../plugins/workbenches/data/src/main/ipc/viewReferences';

it.each(['mysql','postgresql'] as const)('keeps catalog queries within the %s read-only contract',async engine=>{
  const name="可见' ? 数据",database='db',schema=engine==='postgresql'?'sales':undefined;
  const execute=vi.fn(async(sql:string,args:string[])=>{
    expect(sql).not.toContain(name);
    expect(args).toContain(name);
    assertReadOnlySql(sql,engine);
    return {hasError:false,results:[{sql,rows:[],rowCount:0}]};
  });
  const result=await readReferences(engine,{action:'references',includeSource:true,type:'view',database,schema,name},
    execute as never,new AbortController().signal);
  expect(result.partial).toBe(true);
  expect(result.source).toBeUndefined();
  expect(execute).toHaveBeenCalledTimes(2);
});

it('resolves quoted SQLite sources and joins without treating comments, aliases or strings as objects',()=>{
  expect(sqliteSources('CREATE VIEW "test" AS SELECT t.id, \'FROM nope\' FROM main."a.b" t '+
    'JOIN [x y] x ON t.id=x.id /* JOIN hidden */ WHERE EXISTS (SELECT 1 FROM "q""uote")')).toEqual(['a.b','x y','q"uote']);
  expect(sqliteSources('CREATE VIEW v AS SELECT * FROM (SELECT * FROM p) p, "customers" c')).toEqual(['p','customers']);
  expect(sqliteSources('CREATE VIEW v AS SELECT 1 -- FROM sample')).toEqual([]);
  expect(sqliteSources('CREATE VIEW v AS SELECT a IS DISTINCT FROM b FROM t')).toEqual(['t']);
  expect(sqliteSources('CREATE VIEW v AS WITH a AS (SELECT * FROM b), c AS (SELECT * FROM a JOIN z) SELECT * FROM c JOIN main.a'))
    .toEqual(['b','z','a']);
  expect(sqliteSources('CREATE VIEW v AS WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM seq) SELECT * FROM seq'))
    .toEqual([]);
  for(const text of ['CREATE VIEW v AS SELECT * FROM json_each(doc)','CREATE VIEW v AS SELECT * FROM other.db',
    'CREATE VIEW v AS SELECT * FROM (SELECT * FROM missing','CREATE VIEW v AS SELECT * FROM "x','CREATE TABLE v(id INT)']) {
    expect(()=>sqliteSources(text)).toThrow();
  }
});

it('marks unresolved sources and incomplete scans, retaining verified incoming and outgoing links',async()=>{
  const request={action:'references' as const,includeSource:true,type:'view' as const,database:'main',name:'projected'};
  const definition='CREATE VIEW projected AS SELECT * FROM "products" JOIN missing';
  const rows=[
    {name:'products',type:'table',source:null},
    {name:'projected',type:'view',source:definition},
    {name:'related',type:'view',source:'CREATE VIEW related AS SELECT * FROM projected'},
    {name:'unrelated',type:'view',source:'CREATE VIEW unrelated AS SELECT * FROM json_each(x)'},
  ];
  const execute=vi.fn(async(sql:string)=>({hasError:false,results:[{sql,rowCount:rows.length,rows}]}));
  const r=await readReferences('sqlite',request,execute as never,new AbortController().signal);
  expect(r).toEqual({kind:'references',object:{database:'main',name:'projected',type:'view'},source:definition,partial:true,
    incoming:[{database:'main',name:'related',type:'view'}],outgoing:[{database:'main',name:'products',type:'table'}]});
  expect(JSON.stringify(r)).not.toContain('json_each');
  expect(execute).toHaveBeenCalledOnce();
});

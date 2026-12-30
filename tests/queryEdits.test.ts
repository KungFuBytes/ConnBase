import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {SqliteAdapter} from '../plugins/connectors/sqlite/adapter';
import type {SqlBoundQuery} from '../sdk/adapter';
import type {ConnectionRegistry} from '../src/main/drivers/registry';
import {SnapshotSources} from '../src/main/plugins/snapshotSources';
import {QueryEdits} from '../plugins/workbenches/data/src/main/ipc/queryEdits';
import {simpleSelection} from '../src/main/ipc/querySelection';
import {bindParameters,hideParameterDetails} from '../src/shared/utils/sqlParameters';

describe('exact selection provenance',()=>{
  it('accepts only compiler-issued comparison slots in the right dialect and sequence',()=>{
    for(const engine of ['mysql','sqlite','postgresql'] as const){
      const from=engine==='postgresql'?'public.t':'t';
      const text="SELECT a,b FROM "+from+" WHERE note <> ':n $9 ?' AND a>=:n AND b=:n ORDER BY a LIMIT 2";
      const {sql,values}=bindParameters(text,engine,[{name:'n',type:'number',value:'2'}]);
      const target={database:'shop',table:'t',...(engine==='postgresql'?{schema:'public'}:{})};
      expect(simpleSelection(sql,engine,'shop',['a','b'],values.length)).toEqual(target);
      for (const count of [undefined,0,1,3,-1,NaN]) expect(simpleSelection(sql,engine,'shop',['a','b'],count)).toBeUndefined();
      expect(simpleSelection(sql,engine,'shop',['b','a'],values.length)).toBeUndefined();
      const slot=engine==='postgresql'?'$1':'?';
      for(const text of [
        'SELECT '+slot+' FROM '+from,'SELECT * FROM '+slot,'SELECT * FROM '+from+' WHERE '+slot+'=1',
        'SELECT * FROM '+from+' WHERE a='+(engine==='postgresql'?'?':'$1'),
        'SELECT * FROM '+from+' ORDER BY '+slot,'SELECT * FROM '+from+' LIMIT '+slot,
        'SELECT * FROM '+from+' WHERE a='+slot+' OR b=1','SELECT * FROM '+from+' WHERE a='+slot+'; SELECT 1',
        'SELECT * FROM '+from+" WHERE a='? $1'",'SELECT * FROM '+from+' WHERE a=?1',
      ]) expect(simpleSelection(text,engine,'shop',undefined,1),text).toBeUndefined();
    }
    for(const slots of ['$1 AND b=$1','$2 AND b=$1','$1 AND b=$3','$01 AND b=$2','? AND b=$2']){
      expect(simpleSelection('SELECT * FROM public.t WHERE a='+slots,'postgresql','shop',undefined,2)).toBeUndefined();
    }
  });
  it('accepts direct names, explicit schemas and basic filters only',()=>{
    expect(simpleSelection('SELECT * FROM items a','mysql','shop',['id','value'])).toEqual({database:'shop',table:'items'});
    expect(simpleSelection('select a, b from shop.items where a>=1 and b is not null order by a desc limit 5 offset 1;', 'mysql','shop',['a','b'])).toEqual({database:'shop',table:'items'});
    expect(simpleSelection('SELECT * FROM "Sales".Orders WHERE note = \'union all\'','postgresql','shop',['id','note'])).toEqual({database:'shop',table:'orders',schema:'Sales'});
    expect(simpleSelection('SELECT * FROM main.orders','sqlite','sample.db',['id'])).toEqual({database:'sample.db',table:'orders'});
  });
  it('refuses misleading projections, qualifiers, hidden statements and ambiguous sources',()=>{
    for(const text of ['SELECT id FROM items','SELECT id,id FROM items','SELECT id, note AS value FROM items',
      'SELECT * FROM other.items','SELECT * FROM items a WHERE b.id=1','SELECT * FROM items,other','SELECT * FROM items JOIN x ON true',
      'SELECT * FROM items /*! union all select * from x */','select * from items; select * from items',
      'SELECT * FROM items WHERE id IN (SELECT id FROM x)','SELECT * FROM items UNION SELECT * FROM x',
      'SELECT * FROM items WHERE id=1 OR true','SELECT * FROM items WHERE a=1--ok','SELECT * FROM items FOR UPDATE',
      'SELECT * FROM items ORDER BY RAND()','SELECT * FROM items LIMIT 1;/**/','SELECT * FROM items WHERE id=1\u00a0']) {
      expect(simpleSelection(text,'mysql','shop',['id','value']),text).toBeUndefined();
    }
    expect(simpleSelection('select * from t','postgresql','db',['id'])).toBeUndefined();
    expect(simpleSelection('select * from t','mysql','db',['x','x (2)'])).toBeUndefined();
  });
});

describe('host-bound result editing',()=>{
  let db:SqliteAdapter, sources:SnapshotSources, edits:QueryEdits;
  let current:{config:{id:string;type:string;name:string;readOnly:boolean};adapter:SqliteAdapter};
  let privateMode:boolean;
  const review=vi.fn(async()=>false);
  beforeEach(async()=>{
    db=new SqliteAdapter({filePath:':memory:',id:'local',name:'demo',type:'sqlite',env:'local',host:'localhost',
      port:0,readOnly:false,ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
      ssl:{enabled:false,rejectUnauthorized:true},createdAt:'1',updatedAt:'1'});
    await db.connect();
    current={config:{id:'local',name:'demo',type:'sqlite',readOnly:false},adapter:db};
    const registry={getSession:()=>current,getSqlAdapter:()=>db} as unknown as ConnectionRegistry;
    privateMode=false;
    sources=new SnapshotSources(registry,()=>privateMode);
    review.mockClear();
    edits=new QueryEdits(registry,sources,review);
    const r=await db.executeQuery("CREATE TABLE t (a INTEGER,b INTEGER,note TEXT,n INTEGER NOT NULL,PRIMARY KEY(a,b)); INSERT INTO t VALUES(1,1,'first',10),(1,2,'second',20)");
    expect(r.hasError).toBe(false);
  });
  afterEach(async()=>{sources.clear();await db.disconnect();});
  async function read(sql='SELECT * FROM t ORDER BY b DESC',transaction=false) {
    const proof=await edits.capture('local',sql,'memory');
    const result=await db.executeQuery(sql);
    return sources.query(current as unknown as ReturnType<ConnectionRegistry['getSession']>,'memory',result,transaction?()=>true:undefined,proof).results[0].snapshotSource!;
  }
  const inspect=async()=> (await db.executeQuery('SELECT note,n FROM t ORDER BY b')).results[0].rows;
  it('edits a bound row by original composite key without retaining the predicate or its values',async()=>{
    const template='SELECT a,b,n FROM t WHERE note=:filter AND a>=:lo AND b>=:lo';
    const params=[{name:'filter',type:'text' as const,value:'second'},{name:'lo',type:'number' as const,value:'1'}];
    const {sql,values}=bindParameters(template,'sqlite',params);
    const proof=await edits.capture('local',sql,'memory',undefined,values.length);
    expect(proof).toBeDefined();
    expect(JSON.stringify(proof)).not.toContain('second');
    const execute=db.capabilities['sql.bound-query'] as SqlBoundQuery;
    const data=await execute(sql,values,'memory');
    const record=(response:typeof data)=>sources.query(current as unknown as ReturnType<ConnectionRegistry['getSession']>,
      'memory',response,undefined,proof);
    const unrelated=record({...data,results:[{...data.results[0],sql:'SELECT a,b,n FROM other'}]});
    await expect(edits.prepare(unrelated.results[0].snapshotSource!,0)).rejects.toThrow();
    const page=hideParameterDetails(record(data),template);
    const source=page.results[0].snapshotSource!;
    const preview=await edits.prepare(source,0);
    expect(page.results[0].sql).toBe(template);
    expect(JSON.stringify([preview,page])).not.toContain('second');
    expect(preview.keys).toEqual([{name:'a',value:1},{name:'b',value:2}]);
    expect(sources.editSource(source).table).toEqual({database:'memory',table:'t'});
    const request={source,row:0,token:preview.token,changes:[{name:'n',value:30}]};
    await edits.apply(request,()=>{});
    expect(await inspect()).toEqual([{note:'first',n:10},{note:'second',n:30}]);
    await expect(edits.apply(request,()=>{})).rejects.toThrow();
  });
  it('updates exactly one composite identity, handles NULL, consumes the original and rejects replay',async()=>{
    const source=await read();
    const preview=await edits.prepare(source,0);
    expect(preview.keys).toEqual([{name:'a',value:1},{name:'b',value:2}]);
    expect(preview.fields.map(f=>f.name)).toEqual(['note','n']);
    const req={source,row:0,token:preview.token,changes:[{name:'note',value:null},{name:'n',value:23}]};
    await edits.apply(req,()=>{});
    expect(await inspect()).toEqual([{note:'first',n:10},{note:null,n:23}]);
    expect(review).toHaveBeenCalledWith('local',expect.objectContaining({database:'memory',table:'t'}));
    await expect(edits.apply(req,()=>{})).rejects.toThrow();
    await expect(edits.prepare(source,1)).rejects.toThrow();
  });
  it('does not overwrite a concurrent change or keep another field from the rejected edit',async()=>{
    const source=await read();
    const {token}=await edits.prepare(source,1);
    await db.executeQuery("UPDATE t SET note='other' WHERE b=1");
    await expect(edits.apply({source,row:1,token,changes:[{name:'note',value:'mine'},{name:'n',value:42}]},()=>{})).rejects.toThrow(/冲突|原值/);
    expect((await inspect())[0]).toEqual({note:'other',n:10});
  });
  it('does not allow a caller to replace the target, key, value type, selected row or token',async()=>{
    const source=await read();
    for(const extra of [{table:'t'},{row:1},{token:'no'},{changes:[{name:'b',value:4}]},{changes:[{name:'n',value:null}]},
      {changes:[{name:'n',value:'1'}]},{changes:[{name:'note',value:2}]},{changes:[{name:'note',value:'x'},{name:'note',value:'y'}]}]) {
      const {token}=await edits.prepare(source,0);
      await expect(edits.apply({source,row:0,token,changes:[{name:'n',value:4}],...extra},()=>{})).rejects.toThrow();
    }
    expect(review).not.toHaveBeenCalled();
    expect((await inspect())[1]).toEqual({note:'second',n:20});
  });
  it('rejects hidden keys, aliases, views, manual sessions, protected rows and old connections',async()=>{
    await db.executeQuery('CREATE VIEW v AS SELECT * FROM t');
    for (const source of [await read('SELECT a,note FROM t'),await read('SELECT a,b,note AS n FROM t'),
      await read('SELECT * FROM v'),await read(undefined,true)]) await expect(edits.prepare(source,0)).rejects.toThrow();
    const source=await read();
    privateMode=true;
    await expect(edits.prepare(source,0)).rejects.toThrow();
    privateMode=false;
    current={...current};
    await expect(edits.prepare(source,0)).rejects.toThrow();
    current.config.readOnly=true;
    await expect(edits.prepare(await read(),0)).rejects.toThrow();
  });
  it('rejects shadowing, changed schema and lost sessions even after approval',async()=>{
    const req=async()=>{
      const source=await read();
      const {token}=await edits.prepare(source,0);
      return {source,token,row:0,changes:[{name:'note',value:'x'}]};
    };
    const first=await req();
    await db.executeQuery('ALTER TABLE t ADD other TEXT');
    await expect(edits.apply(first,()=>{})).rejects.toThrow();
    const second=await req();
    review.mockImplementationOnce(async()=>{current={...current};return true;});
    await expect(edits.apply(second,()=>{})).rejects.toThrow();
    expect((await inspect())[1].note).toBe('second');
    await db.executeQuery('CREATE TEMP TABLE t(a INTEGER PRIMARY KEY,note TEXT);INSERT INTO t VALUES(1,NULL)');
    await expect(edits.prepare(await read(),0)).rejects.toThrow();
  });
  it('never infers a new primary key from a replacement table after selecting',async()=>{
    const source=await read();
    await db.executeQuery("ALTER TABLE t RENAME TO old_t; CREATE TABLE t(a INTEGER,b INTEGER PRIMARY KEY,note TEXT,n INTEGER NOT NULL); INSERT INTO t VALUES(2,2,'second',20)");
    await expect(edits.prepare(source,0)).rejects.toThrow(/变化/);
    expect(review).not.toHaveBeenCalled();
  });
  it('rejects even a same-schema recreation on SQLite and a lossy text identity',async()=>{
    const source=await read();
    await db.executeQuery("DROP TABLE t; CREATE TABLE t (a INTEGER,b INTEGER,note TEXT,n INTEGER NOT NULL,PRIMARY KEY(a,b)); INSERT INTO t VALUES(1,1,'first',10),(1,2,'second',20)");
    await expect(edits.prepare(source,0)).rejects.toThrow(/变化/);
    await db.executeQuery("CREATE TABLE bad(k TEXT PRIMARY KEY,v TEXT); INSERT INTO bad VALUES(CAST(X'FF' AS TEXT),'x'),(CAST(X'EFBFBD' AS TEXT),'x')");
    await expect(edits.prepare(await read('SELECT * FROM bad ORDER BY k DESC LIMIT 1'),0)).rejects.toThrow();
  });
});

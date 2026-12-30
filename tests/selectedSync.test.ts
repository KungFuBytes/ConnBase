import {expect,it,vi} from 'vitest';
import {SelectedSync} from '../plugins/workbenches/data/src/main/io/selectedSync';
import type {ComparisonData} from '../plugins/workbenches/data/src/main/io/largeComparison';
import type {ComparedRow,ComparisonMapping} from '../src/shared/types/rowComparison';
import type {SqlVerifiedMerge,SqlRowStream} from '../sdk/adapter';
import type {IoJob} from '../src/main/io/jobs';
import {ConnectionRegistry} from '../src/main/drivers/registry';
import {attachTestDriver} from './fixtures/connector';
import {checkMappedComparison} from './fixtures/mappedComparisonContract';

it.skipIf(!process.env.CONNBASE_TEST_DEV_CBP_DIR)('签名 SQLite 异名映射支持主键新增与反序业务键更新',async()=>{
  const registry=new ConnectionRegistry();
  try {
    const status=await registry.connect({
      ...attachTestDriver(registry,'sqlite'),connectorSource:'local',id:'mapped',type:'sqlite',
      filePath:':memory:',name:'mapped',env:'local',host:'',port:0,createdAt:'',updatedAt:'',
      ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},
      ssl:{enabled:false,rejectUnauthorized:true},
    });
    expect(status.status,status.error).toBe('connected');
    await checkMappedComparison(registry,'mapped','memory');
  } finally {await registry.disconnectAll();}
},60000);

function fixture(production=false,ignoreExtra=false,mode:'names'|'primary'|'unique'='names') {
  const controller=new AbortController();
  const job:IoJob={signal:controller.signal,progress:vi.fn()};
  const data:ComparedRow[]=[
    {key:{id:1},status:'left',left:{id:1,v:'secret',extra:'all'},different:[]},
    {key:{id:2},status:'changed',left:{id:2,v:'new',extra:'left'},
      right:{id:2,v:'old',extra:'untouched'},different:['v','extra']},
    {key:{id:3},status:'right',right:{id:3,v:'present',extra:''},different:[]},
  ];
  const unique=mode==='unique';
  const identities=unique?{left:['ref'],right:['v']}:undefined;
  const mapping:ComparisonMapping=mode==='names'?{kind:'names'}:{kind:'pairs',key:mode,stamp:'proof',pairs:[
    {left:'id',right:'code'},{left:'v',right:'extra'},{left:'extra',right:unique?'ref':'v'},
  ]};
  if (mode!=='names') {
    if (unique) {
      data[0].left!.ref=10;
      data[1].left!.ref=11;
    }
    data[1].right=unique?{v:91,code:2,extra:'old',ref:'untouched'}:{code:2,extra:'old',v:'untouched'};
  }
  const source=data.filter(r=>r.left).map(r=>structuredClone(r.left!));
  const target=structuredClone(data[1].right!);
  const opt={omitObservation:false,lost:false,rawError:false};
  let sent=0;
  const stream:SqlRowStream=async(_req,push)=>{await push(source);};
  const merge:SqlVerifiedMerge=async(req,produce,observe)=>{
    if (opt.rawError) throw Error('private target connection details');
    if (mode!=='names') expect(req).toMatchObject(unique
      ? {mode:'update',keys:['v'],fields:['v','code','extra','ref']}
      : {mode:'upsert',keys:['code'],fields:['code','extra','v']});
    await produce(async rows=>{
      if (!opt.omitObservation) await observe(rows.map(row=>row[req.keys[0]]===1?
        {action:'insert',before:null}:{action:'update',before:target}));
      if (!req.preview) {
        expect(rows).toEqual(unique?[{v:91,code:2,extra:'new',ref:'untouched'}]:mode==='primary'?
          [{code:1,extra:'secret',v:'all'},{code:2,extra:'new',v:'untouched'}]:
          [{id:1,v:'secret',extra:'all'},{id:2,v:'new',extra:'untouched'}]);
        sent++;
      }
    });
    if (opt.lost) throw Error('lost response after driver work');
  };
  const adapter={capabilities:{'sql.stream-rows':stream,'sql.verified-merge':merge}};
  const registry={getSqlAdapter:()=>adapter,getSession:()=>({config:{type:'postgresql'}})};
  const t={connectionId:'id',database:'db',schema:'public'};
  const approve=vi.fn(async()=>production);
  const scope={sync:{production},recheck:vi.fn(async()=>{})};
  const comparison={scope,identities,left:{...t,table:'src'},right:{...t,table:'dest'},leftColumns:[
    ...(unique?[{name:'ref',primaryKey:true}]:[]),{name:'id',primaryKey:!unique},{name:'v'},{name:'extra'}],
    summary:{mapping,keys:['id'],fields:ignoreExtra?['v']:['v','extra'],ignored:ignoreExtra?['extra']:[],leftRows:2},
    spool:{async *blocks(index:number){
      yield data.filter(r=>r.status===(index===0?'left':'changed'));
    }}} as unknown as ComparisonData;
  const sync=new SelectedSync(comparison,registry as never,approve);
  const ids=data.slice(0,2).map(row=>sync.id(row)).filter((id):id is string=>id!==null);
  const preview={action:'syncPreview' as const,requestId:'test',token:'report',selected:ids,fields:['v']};
  const run=(req:Parameters<SelectedSync['run']>[0])=>sync.run(req,job,()=>job.signal.throwIfAborted());
  const plan=async()=>{
    const result=await run(preview);
    if(result.kind!=='syncPreview') throw Error('missing preview');
    return {result,apply:{action:'syncApply' as const,requestId:'test',token:'report',approval:result.approval,confirmTable:'dest'}};
  };
  return {source,target,data,mapping,preview,plan,run,ids,sync,approve,scope,opt,controller,sent:()=>sent};
}

it('keeps source names in the plan but writes the swapped physical target columns',async()=>{
  const f=fixture(false,true,'primary');
  await expect(f.run({...f.preview,fields:['extra']})).rejects.toThrow();
  await expect(f.run({...f.preview,mapping:{kind:'names'}} as never)).rejects.toThrow();
  const {result,apply}=await f.plan();
  expect(result.rows).toStrictEqual([
    {id:f.ids[0],action:'insert',fields:['id','v','extra'],ignoredValues:{extra:'all'}},
    {id:f.ids[1],action:'update',fields:['v']},
  ]);
  expect(await f.run(apply)).toEqual({kind:'synced',insert:1,update:1});
  expect(f.sent()).toBe(1);
});

it('uses only the internal right primary key even when both private IDs collide with public names',async()=>{
  const f=fixture(false,true,'unique');
  expect(f.sync.id(f.data[0])).toBeNull();
  const {result,apply}=await f.plan();
  expect(result.rows).toStrictEqual([{id:f.ids[0],action:'update',fields:['v']}]);
  expect(await f.run(apply)).toEqual({kind:'synced',insert:0,update:1});
  expect(f.sent()).toBe(1);
  for (const key of ['v','code','ref']) {
    const stale=fixture(false,true,'unique');
    const {apply}=await stale.plan();
    stale.target[key]='replaced';
    await expect(stale.run(apply)).rejects.toThrow(/变化/);
    expect(stale.sent()).toBe(0);
  }
});

it('refuses incomplete or overlapping mapped fields before previewing',async()=>{
  for (const problem of ['missing','duplicate','alias']) {
    const f=fixture(false,true,'unique');
    if (f.mapping.kind!=='pairs') throw Error();
    if (problem==='missing') f.mapping.pairs.pop();
    if (problem==='duplicate') f.mapping.pairs[2].right='extra';
    if (problem==='alias') f.mapping.pairs[1].right='v';
    await expect(f.plan()).rejects.toThrow();
    expect(f.sent()).toBe(0);
  }
});

it('binds opaque row handles to one report and passes full before-images while updating selected columns',async()=>{
  const f=fixture();
  expect(f.sync.id(f.data[2])).toBeNull();
  expect(f.sync.id(structuredClone(f.data[0]))).toBe(f.ids[0]);
  expect(fixture().ids[0]).not.toBe(f.ids[0]);
  const {result,apply}=await f.plan();
  expect(result.rows).toEqual([{action:'insert',id:f.ids[0],fields:['id','v','extra'],ignoredValues:{}},
    {action:'update',id:f.ids[1],fields:['v']}]);
  expect(JSON.stringify(result)).not.toMatch(/secret|untouched|new|old|present/);
  expect(f.sent()).toBe(0);
  expect(await f.run(apply)).toEqual({kind:'synced',insert:1,update:1});
  expect(f.sent()).toBe(1);
  await expect(f.run(apply)).rejects.toThrow();
});

it('shows ignored values only for inserts and refuses attempts to override the original rows',async()=>{
  const f=fixture(false,true);
  await expect(f.run({...f.preview,fields:['extra']})).rejects.toThrow();
  await expect(f.run({...f.preview,ignoredValues:{extra:'replacement'}} as never)).rejects.toThrow();
  const {result,apply}=await f.plan();
  expect(result.rows).toEqual([
    {id:f.ids[0],action:'insert',fields:['id','v','extra'],ignoredValues:{extra:'all'}},
    {id:f.ids[1],action:'update',fields:['v']},
  ]);
  expect(JSON.stringify(result)).not.toMatch(/untouched|secret|left/);
  f.source[0].extra='other';
  await expect(f.run(apply)).rejects.toThrow(/变化/);
  expect(f.sent()).toBe(0);
});

it('blocks selection injection, arbitrary target or values, invalid columns, duplicates and changes without a selected field',async()=>{
  const f=fixture();
  for (const patch of [{selected:[]},{selected:fixture().ids},{selected:Array(501).fill(f.ids[1])},
    {selected:[f.ids[1],f.ids[1]]},{fields:['id']},{fields:['v','v']},{fields:['extra','v']},
    {fields:[]},{filter:'left'},{target:'evil'},{rows:[{id:7}]}]) {
    await expect(f.run({...f.preview,...patch})).rejects.toThrow();
  }
  expect(f.sent()).toBe(0);
});

it('rejects replaced, expired, retargeted and unconfirmed production approvals',async()=>{
  const f=fixture(true);
  const older=await f.plan();
  const latest=await f.plan();
  await expect(f.run(older.apply)).rejects.toThrow();
  await expect(f.run(latest.apply)).rejects.toThrow();
  const {apply,result}=await f.plan();
  const clock=vi.spyOn(Date,'now').mockReturnValue(result.expiresAt);
  try {await expect(f.run(apply)).rejects.toThrow();} finally { clock.mockRestore(); }
  await expect(f.run({...(await f.plan()).apply,confirmTable:'other'})).rejects.toThrow();
  f.approve.mockResolvedValueOnce(false);
  await expect(f.run((await f.plan()).apply)).rejects.toThrow(/生产/);
  expect(f.sent()).toBe(0);
});

it('stops on incomplete streams, changed unselected values and key ambiguities',async()=>{
  for (const where of ['source','target','duplicate','truncated','key','mixed']) {
    const f=fixture();
    const {apply}=await f.plan();
    if (where==='source') f.source[1].extra='changed';
    if (where==='target') f.target.extra='changed';
    if (where==='duplicate') f.source[0]=f.source[1];
    if (where==='truncated') f.source.pop();
    if (where==='key') f.source[0].id='1';
    if (where==='mixed') f.target.id='2';
    await expect(f.run(apply)).rejects.toThrow(/变化/);
    expect(f.sent()).toBe(0);
  }
});

it('requires typed values, complete transaction observations and a commit acknowledgement',async()=>{
  const f=fixture();
  f.data[0].left!.v=new Uint8Array([4]);
  await expect(f.plan()).rejects.toThrow(/无损/);
  f.data[0].left!.v='secret';
  f.opt.omitObservation=true;
  await expect(f.plan()).rejects.toThrow();
  f.opt.omitObservation=false;
  f.opt.rawError=true;
  await expect(f.plan()).rejects.toThrow(/^同步未完成/);
  f.opt.rawError=false;
  const {apply}=await f.plan();
  f.opt.lost=true;
  await expect(f.run(apply)).rejects.toThrow(/确认提交结果/);
  await expect(f.run(apply)).rejects.toThrow(/确认已失效/);
});

it('checks cancellation and the scope again after an approval dialog',async()=>{
  const f=fixture(true);
  const {apply}=await f.plan();
  f.approve.mockImplementationOnce(async()=>{f.controller.abort();return true;});
  await expect(f.run(apply)).rejects.toMatchObject({name:'AbortError'});
  expect(f.sent()).toBe(0);
});

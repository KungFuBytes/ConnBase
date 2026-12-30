import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { WebContents } from 'electron';
import { describe,expect,it,vi } from 'vitest';
import type { SqlRowStream, SqlVerifiedAppend, SqlVerifiedMerge, SqlVerifiedBatch } from '../sdk/adapter';
import type { ConnectionRegistry } from '../src/main/drivers/registry';
import { IoJobs } from '../src/main/io/jobs';
import { TableTransfers } from '../plugins/workbenches/data/src/main/io/transfer';
import { TransferBatches } from '../plugins/workbenches/data/src/main/io/transferBatch';
import { TransferRecoveries } from '../plugins/workbenches/data/src/main/io/transferRecovery';
import type { StoredTransferRecovery } from '../src/main/storage/transferRecovery';
import type { TransferRecoveryRef } from '../src/shared/types/transfer';
import { targetRelations, transferGraph, transferOrder, type TargetRelations } from '../plugins/workbenches/data/src/main/io/transferOrder';
import { ProductionDeclined } from '../src/main/ipc/production';
import type { ForeignKeyMeta } from '../src/shared/types/database';
import type { TransferBatchRequest, TransferItem, TransferRequest } from '../src/shared/types/transfer';

const items:TransferItem[]=['alpha','beta','gamma'].map(table=>({
  mode:'append',
  source:{connectionId:'src',database:'sample',table},
  target:{connectionId:'dst',database:'copy',table},
  mapping:['id','value'].map(name=>({source:name,target:name})),
}));
const confirmTables=items.map(item=>item.target.table);
const owner=()=>Object.assign(new EventEmitter(),{isDestroyed:()=>false,send:()=>{}}) as unknown as WebContents;

function fixture(approve?:()=>Promise<void>,merge?:SqlVerifiedMerge) {
  const config={type:'mysql',readOnly:false,env:'prod'};
  const tab=owner();
  const flags={lost:false,changed:false,large:false,denied:false};
  const relations=new Map<string,readonly ForeignKeyMeta[]|undefined>();
  const getTableStructure=async(database:string,table:string)=>({database,table,
    foreignKeys:database==='copy' && relations.has(table)?relations.get(table):[],columns:[
    {name:'id',type:'int',primaryKey:true,nullable:false},{name:'value',type:'int',primaryKey:false,nullable:true,defaultValue:null},
  ]});
  type Row={id:number|string,value:string|number|null};
  const data=new Map<string,Row[]>(),existing=new Map<string,Row[]>();
  const tableFrom=(sql:string)=>sql.split(' FROM ')[1].split('`')[3];
  const read:SqlRowStream=async ({sql},push)=>{
    const rows=data.get(tableFrom(sql))??
      [{id:1,value:flags.large?'x'.repeat(4*1024*1024):relations.size?1:'private-value'}];
    for(let i=0;i<rows.length;i+=61)await push(rows.slice(i,i+61));
  };
  const stored:SqlRowStream=async ({sql,fields,database},push)=>{
    if(database==='other' && flags.denied) throw Error('private-account private-value');
    const rows=existing.get(database+'.'+tableFrom(sql))??[];
    if(rows.length) await push(rows.map(row=>Object.fromEntries(fields.map(k=>[k,row[k as keyof typeof row]]))));
  };
  const append=vi.fn<SqlVerifiedAppend>(async (req,produce)=>{
    const key=req.database+'.'+req.table,stored=[...(existing.get(key)??[])];
    await produce(async rows=>{expect(rows.length).toBeLessThanOrEqual(128);stored.push(...rows as Row[]);});
    existing.set(key,stored);
    if (flags.lost && req.table==='beta') throw Error('提交结果未知：private-error');
  });
  const src={getTableStructure,capabilities:{'sql.stream-rows':read,
    'sql.schema-session':async({table}:{table:string},work:(session:unknown)=>Promise<void>)=>
      work({inspect:async()=>({identity:'origin-'+table,revision:'source-v1'})})}};
  const dst={getTableStructure,capabilities:{'sql.stream-rows':stored,'sql.verified-append':append,'sql.verified-merge':merge}};
  const registry={getSession:()=>({config}),getSqlAdapter:(id:string)=>id==='src'?src:flags.changed?{...dst}:dst} as unknown as ConnectionRegistry;
  const jobs=new IoJobs();
  const batches=new TransferBatches(registry,approve);
  const run=(req:TransferBatchRequest,client=tab)=>jobs.run(client,req.requestId,job=>batches.run(client,req,job,()=>{}));
  const preview=async()=>{
    const result=await run({action:'preview',items,requestId:randomUUID()});
    if (result.kind!=='preview') throw Error('missing preview');
    return result.preview.token;
  };
  const apply=(token:string,client=tab)=>run({action:'apply',token,confirmTables,requestId:randomUUID()},client);
  const transfer=new TableTransfers(registry);
  const single=(req:TransferRequest)=>jobs.run(tab,req.requestId,job=>transfer.run(tab,req,job));
  return {run,preview,apply,append,flags,config,batches,tab,registry,jobs,single,relations,data,existing};
}

describe('传输按实时列定义核对转换',()=>{
  function withTypes(from:string,to:string) {
    const f=fixture();
    for (const [id,type] of [['src',from],['dst',to]]) {
      const adapter=f.registry.getSqlAdapter(id);
      const original=adapter.getTableStructure;
      adapter.getTableStructure=async(...args)=>{
        const result=await original(...args);
        result.columns[1].type=type;
        return result;
      };
    }
    return f;
  }
  it('把转换前的字段和实际拟写值一起预览，传输再次按原值转换',async()=>{
    const f=withTypes('varchar(20)','int');
    f.data.set('alpha',[{id:7,value:'42'},{id:8,value:null}]);
    const preview=(await f.single({...items[0],action:'preview',requestId:randomUUID()})).preview!;
    expect(preview.sample).toEqual([{id:7,value:42},{id:8,value:null}]);
    expect(preview.conversions).toEqual([{source:'value',target:'value',from:'varchar(20)',to:'int',samples:['42',null]}]);
    await f.single({action:'apply',token:preview.token,requestId:randomUUID(),confirmTable:'alpha'});
    expect(f.existing.get('copy.alpha')).toEqual(preview.sample);
  });
  it('用真实数据复核跨批次越界、无损转换与来源漂移，不回显原值',async()=>{
    const f=withTypes('varchar(20)','int');
    const rows=Array.from({length:135},(_,i)=>({id:i,value:String(i+1)}));
    f.data.set('alpha',rows);
    const preview=(await f.single({...items[0],action:'preview',requestId:randomUUID()})).preview!;
    expect(preview.conversions![0].samples).toEqual(['1','2','3','4','5']);
    rows[134].value='007private';
    const apply=f.single({action:'apply',token:preview.token,requestId:randomUUID(),confirmTable:'alpha'});
    await expect(apply).rejects.toThrow(/135 行.*value.*前导零/);
    await expect(apply).rejects.not.toThrow(/007private/);
    expect(f.existing.size).toBe(0);
  });
  it('批量预检拦截末表舍入，修正后所有表均显示实际小数位',async()=>{
    const f=withTypes('decimal(9,4)','decimal(7,2)');
    for (const name of confirmTables) f.data.set(name,[{id:1,value:name==='gamma'?'12.3501':'12.3500'}]);
    const plan=()=>f.run({action:'preview',requestId:randomUUID(),items});
    expect(await plan()).toMatchObject({kind:'error',message:expect.stringMatching(/第 3 张表.*第 1 行.*舍入/)});
    expect(f.append).not.toHaveBeenCalled();
    f.data.set('gamma',[{id:1,value:'-12.3500'}]);
    const result=await plan();
    if(result.kind!=='preview')throw Error('preview missing');
    expect(result.preview.tables.map(t=>t.sample[0].value)).toEqual(['12.35','12.35','-12.35']);
    expect(result.preview.tables[2].conversions?.[0].samples).toEqual(['-12.3500']);
    expect(await f.apply(result.preview.token)).toMatchObject({kind:'report'});
    expect(f.existing.get('copy.gamma')).toEqual([{id:1,value:'-12.35'}]);
  });
});

function resumable() {
  const f=fixture();
  let record:StoredTransferRecovery|undefined;
  let revision='stored-connection-v1';
  const save=vi.fn((value:StoredTransferRecovery,previous?:string)=>{
    expect(record?.revision).toBe(previous);
    record=structuredClone(value);
  });
  const store={
    listTransferRecoveries:()=>record?[structuredClone(record)]:[],
    saveTransferRecovery:save,
    removeTransferRecovery:(id:string,version:string)=>{
      expect(record).toMatchObject({id,revision:version});
      record=undefined;
    },
    connectionRevision:()=>revision,
  };
  const driver={id:'sql',version:'1.0.0'};
  const session=f.registry.getSession;
  f.registry.getSession=id=>({...session(id),driver} as ReturnType<ConnectionRegistry['getSession']>);
  const approve=vi.fn(async()=>{});
  function launch() {
    const window=owner();
    const manager=new TransferRecoveries(store,f.registry);
    const runner=new TransferBatches(f.registry,approve,undefined,manager);
    const run=(req:TransferBatchRequest)=>f.jobs.run(window,req.requestId,job=>runner.run(window,req,job,()=>{}));
    return {
      window,manager,runner,
      preview:async(batch=items)=>{
        const p=await run({action:'preview',items:batch,requestId:randomUUID()});
        if(p.kind!=='preview')throw Error(JSON.stringify(p));
        return p.preview.token;
      },
      persist:(token:string)=>run({action:'apply',token,confirmTables,persist:true,requestId:randomUUID()}),
      apply:(token:string,names:string[])=>run({action:'apply',token,confirmTables:names,requestId:randomUUID()}),
      resume:(ref:TransferRecoveryRef)=>run({action:'resume',...ref,requestId:randomUUID()}),
      retry:(reportToken:string)=>run({action:'retry',reportToken,requestId:randomUUID()}),
    };
  }
  return {...f,save,approve,driver,launch,current:()=>structuredClone(record),change:()=>{revision+='!';}};
}

describe('多表传输跨窗口恢复',()=>{
  it('仅保存整表计划和摘要，未知提交不重放，重启后读取最后一张表的新数据并逐表重新审批',async()=>{
    const f=resumable(), a=f.launch();
    f.flags.lost=true;
    const first=await a.persist(await a.preview());
    if(first.kind!=='report'||!first.report.recovery)throw Error('missing receipt');
    const ref=first.report.recovery;
    expect(f.current()?.entries.map(e=>e.status)).toEqual(['committed','unknown','not-run']);
    expect(JSON.stringify(f.current())).not.toMatch(/private|requestId|token|sample":|counts|digest|password|stored-connection/);
    expect(a.runner.exportJson(a.window,first.report.reportToken)).not.toContain(ref.id);
    a.window.emit('destroyed');
    const b=f.launch();
    const list=b.manager.manage({action:'list'});
    expect(list).toEqual([expect.objectContaining({...ref,active:false})]);
    expect(JSON.stringify(list)).not.toMatch(/signature|binding/);
    expect(b.manager.manage({action:'open',...ref})).toEqual(list);
    f.data.set('gamma',[{id:3,value:'new-data'}]);
    const p=await b.resume(ref);
    if(p.kind!=='preview')throw Error(JSON.stringify(p));
    expect(p.preview.tables).toMatchObject([{sourceTable:'gamma',sample:[{id:3,value:'new-data'}]}]);
    expect(f.append).toHaveBeenCalledTimes(2);
    await expect(b.apply(p.preview.token,['beta'])).rejects.toThrow(/按顺序/);
    const done=await b.apply(p.preview.token,['gamma']);
    if(done.kind!=='report'||!done.report.recovery)throw Error('missing receipt');
    expect(f.approve).toHaveBeenCalledTimes(3);
    expect(f.existing.get('copy.gamma')).toEqual([{id:3,value:'new-data'}]);
    expect(f.current()?.entries.map(e=>e.status)).toEqual(['committed','unknown','committed']);
    expect(()=>b.manager.manage({action:'remove',...ref})).toThrow();
    expect(await b.resume(done.report.recovery)).toMatchObject({kind:'error'});
    expect(b.manager.manage({action:'remove',...done.report.recovery})).toEqual([]);
    b.window.emit('destroyed');
  });

  it('同批重试与跨窗口预检共享版本，一次提交后失效，取消生产确认的表可续做',async()=>{
    const f=resumable(),a=f.launch(),b=f.launch();
    f.approve.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new ProductionDeclined());
    const first=await a.persist(await a.preview());
    if(first.kind!=='report'||!first.report.recovery)throw Error('missing receipt');
    const again=await a.retry(first.report.reportToken);
    const p=await b.resume(first.report.recovery);
    if(again.kind!=='preview'||p.kind!=='preview')throw Error('missing preview');
    expect(p.preview.tables.map(t=>t.targetTable)).toEqual(['beta','gamma']);
    const names=['beta','gamma'];
    expect(await a.apply(again.preview.token,names)).toMatchObject({kind:'report'});
    expect(f.current()).toBeUndefined();
    expect(await b.apply(p.preview.token,names)).toMatchObject({kind:'error',beforeWrite:true});
    expect(f.append).toHaveBeenCalledTimes(3);
    a.window.emit('destroyed'); b.window.emit('destroyed');
  });

  it('写入前先落盘为未知，期间不可删除或并发恢复。若提交后落盘失败，重启也不会重放',async()=>{
    const f=resumable(),a=f.launch();
    let before:string[]|undefined,locked=false;
    const append=f.append.getMockImplementation()!;
    f.append.mockImplementationOnce(async(...args)=>{
      before=f.current()?.entries.map(e=>e.status);
      const [{id,revision,active}]=a.manager.manage({action:'list'});
      locked=active;
      expect(()=>a.manager.manage({action:'remove',id,revision})).toThrow();
      expect(await a.resume({id,revision})).toMatchObject({kind:'error'});
      await append(...args);
      f.save.mockImplementationOnce(()=>{throw Error('private-disk-error');});
    });
    const result=await a.persist(await a.preview());
    expect(result).toMatchObject({kind:'error'});
    expect(JSON.stringify(result)).not.toContain('private');
    expect(locked).toBe(true);
    expect(before).toEqual(['unknown','not-run','not-run']);
    expect(f.current()?.entries.map(e=>e.status)).toEqual(before);
    expect(f.append).toHaveBeenCalledTimes(1);
    expect(f.existing.get('copy.alpha')).toHaveLength(1);
    a.window.emit('destroyed');
    const b=f.launch();
    const [{id,revision}]=b.manager.manage({action:'list'});
    expect(await b.resume({id,revision})).toMatchObject({kind:'preview',preview:{tables:[{targetTable:'beta'},{targetTable:'gamma'}]}});
    b.window.emit('destroyed');
  });

  it('创建或写前标记失败时禁止调用写入，且不暴露存储错误细节',async()=>{
    for(const first of [true,false]) {
      const f=resumable(),a=f.launch();
      if(!first)f.save.mockImplementationOnce(f.save.getMockImplementation()!);
      f.save.mockImplementationOnce(()=>{throw Error('private-disk-path');});
      const result=await a.persist(await a.preview());
      expect(result).toMatchObject({kind:'error',beforeWrite:true});
      expect(JSON.stringify(result)).not.toContain('private');
      expect(f.append).not.toHaveBeenCalled();
      a.window.emit('destroyed');
    }
  });

  it('预检后重连到同结构库，不能把旧预览绑定到新会话或请求生产授权',async()=>{
    const f=resumable(),a=f.launch();
    const token=await a.preview();
    f.flags.changed=true;
    f.approve.mockRejectedValueOnce(new ProductionDeclined());
    expect(await a.persist(token)).toMatchObject({kind:'error',beforeWrite:true});
    expect(f.approve).not.toHaveBeenCalled();
    expect(f.save).not.toHaveBeenCalled();
    expect(f.append).not.toHaveBeenCalled();
    a.window.emit('destroyed');
  });
  it('首表复核被拒绝时不留下重复的新计划，恢复已有计划时保留原记录',async()=>{
    const f=resumable(),a=f.launch();
    const token=await a.preview();
    f.relations.set('gamma',[fk('alpha')]);
    expect(await a.persist(token)).toMatchObject({kind:'error',beforeWrite:true});
    expect(f.current()).toBeUndefined();
    f.relations.clear();
    f.approve.mockRejectedValueOnce(new ProductionDeclined());
    const done=await a.persist(await a.preview());
    if(done.kind!=='report'||!done.report.recovery)throw Error('missing receipt');
    const original=f.current(),p=await a.resume(done.report.recovery);
    if(p.kind!=='preview')throw Error('missing preview');
    f.relations.set('gamma',[fk('alpha')]);
    expect(await a.apply(p.preview.token,confirmTables)).toMatchObject({kind:'error',beforeWrite:true});
    expect(f.current()).toEqual(original);
    expect(f.append).not.toHaveBeenCalled();
    a.window.emit('destroyed');
  });
  it.each(['schema','connection','driver','readonly','removed'])('恢复拒绝过时的目标 %s',async change=>{
    const f=resumable(),a=f.launch();
    f.approve.mockRejectedValueOnce(new ProductionDeclined());
    const done=await a.persist(await a.preview());
    if(done.kind!=='report'||!done.report.recovery)throw Error('missing receipt');
    const ref=done.report.recovery;
    if(change==='schema')f.relations.set('beta',[fk('alpha')]);
    if(change==='connection')f.change();
    if(change==='driver')f.driver.version='1.0.1';
    if(change==='readonly')f.config.readOnly=true;
    if(change==='removed')a.manager.manage({action:'remove',...ref});
    expect(await a.resume(ref)).toMatchObject({kind:'error'});
    expect(f.append).not.toHaveBeenCalled();
    a.window.emit('destroyed');
  });
  it('不持久化筛选字面量，不允许从恢复请求注入计划',async()=>{
    const f=resumable(),a=f.launch();
    const scoped=structuredClone(items);
    scoped[0].filter={whereClause:"value='private-text'",totalRows:1,sortDirection:'ASC'};
    const token=await a.preview(scoped);
    expect(await a.persist(token)).toMatchObject({kind:'error',beforeWrite:true});
    expect(f.save).not.toHaveBeenCalled();
    expect(f.append).not.toHaveBeenCalled();
    await expect(a.resume({id:randomUUID(),revision:randomUUID(),items} as TransferRecoveryRef)).rejects.toThrow();
    a.window.emit('destroyed');
  });
});

function fk(referencedTable:string,referencedSchema='copy',column='value') {
  return {name:'fk_'+referencedTable+'_'+column,column,referencedTable,referencedSchema,referencedColumn:'id'};
}

describe('整批事务',()=>{
  type Apply=Extract<Parameters<SqlVerifiedBatch>[1],{action:'apply'}>;
  type Write=(tables:Parameters<SqlVerifiedBatch>[0],work:Apply['work'],verified:Apply['verified'])=>Promise<void>;
  function driver(write:Write,state={digest:'a'.repeat(64)}) {
    const call:SqlVerifiedBatch=async(tables,operation)=>{
      if (operation.action==='inspect') return state.digest;
      if (operation.action!=='apply' || operation.digest!==state.digest)
        throw Error('目标表身份或结构已变化，请重新预检。');
      await write(tables,operation.work,operation.verified);
      return state.digest;
    };
    return call;
  }
  function pair() {
    const approve=vi.fn(async()=>{});
    const f=fixture(approve);
    f.relations.set('alpha',[fk('beta')]);
    f.relations.set('beta',[fk('alpha')]);
    f.data.set('alpha',[{id:1,value:null},{id:3,value:2}]);
    f.data.set('beta',[{id:2,value:1}]);
    const written:number[]=[];
    const state={digest:'a'.repeat(64)};
    const batch=vi.fn<Write>(async(tables,work,verified)=>{
      expect(approve).toHaveBeenCalledTimes(2);
      expect(tables.map(t=>t.table)).toEqual(['alpha','beta']);
      await work(async (index,rows)=>{
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.length).toBeLessThanOrEqual(128);
        for (const row of rows) {
          expect(index).toBe(row.id===2?1:0);
          written.push(Number(row.id));
        }
      });
      verified();
    });
    const adapter=f.registry.getSqlAdapter('dst');
    Object.assign(adapter.capabilities!,{'sql.verified-batch':driver(batch,state)});
    const preview=()=>f.run({action:'preview',atomic:true,items:items.slice(0,2),requestId:randomUUID()});
    const token=async()=>{
      const p=await preview();
      if (p.kind!=='preview') throw Error(JSON.stringify(p));
      expect(p.preview.atomic).toEqual({segments:3,first:[
        {table:'alpha',rows:1},{table:'beta',rows:1},{table:'alpha',rows:1}]});
      return p.preview.token;
    };
    const submit=(token:string,extra:object={})=>f.run({action:'apply',atomic:true,token,
      confirmTables:['alpha','beta'],requestId:randomUUID(),...extra});
    return {f,approve,batch,adapter,preview,token,submit,written,state};
  }
  it('整批事务保留空表的预检、审批和回执，只为有数据的表安排写入段',async()=>{
    const {f,preview,submit,written,approve}=pair();
    f.data.set('beta',[]);
    f.data.set('alpha',[]);
    expect(await preview()).toMatchObject({kind:'error',message:expect.stringContaining('全部为空')});
    f.data.set('alpha',[{id:1,value:2}]);
    expect(await preview()).toMatchObject({kind:'error'});
    f.data.set('alpha',[{id:1,value:null}]);
    const result=await preview();
    if(result.kind!=='preview')throw Error(JSON.stringify(result));
    expect(result.preview.atomic).toEqual({segments:1,first:[{table:'alpha',rows:1}]});
    expect(result.preview.tables.map(t=>t.total)).toEqual([1,0]);
    expect(await submit(result.preview.token)).toMatchObject({kind:'report',report:{atomic:true,checks:[
      {status:'committed',expectedRows:1,verifiedRows:1},{status:'committed',expectedRows:0,verifiedRows:0},
    ]}});
    expect(approve).toHaveBeenCalledTimes(2);
    expect(written).toEqual([1]);
  });
  it('预检时为空的表在确认时有数据，写入前拦截整批',async()=>{
    const {f,preview,submit,batch,approve}=pair();
    f.data.set('alpha',[{id:1,value:null}]);
    f.data.set('beta',[]);
    const result=await preview();
    if(result.kind!=='preview')throw Error(JSON.stringify(result));
    approve.mockImplementationOnce(async()=>{f.data.set('beta',[{id:2,value:1}]);});
    expect(await submit(result.preview.token)).toMatchObject({kind:'error',beforeWrite:true});
    expect(batch).not.toHaveBeenCalled();
  });
  it('第二次审批后来源表身份变化，即使行值完全相同也不允许提交',async()=>{
    const {f,batch,approve,token,submit}=pair();
    const key=await token();
    approve.mockImplementationOnce(async()=>{}).mockImplementationOnce(async()=>{
      Object.assign(f.registry.getSqlAdapter('src').capabilities!,{
        'sql.schema-session':async({table}:{table:string},work:(s:unknown)=>Promise<void>)=>
          work({inspect:async()=>({identity:'origin-'+table,revision:table==='beta'?'source-v2':'source-v1'})}),
      });
    });
    expect(await submit(key)).toMatchObject({kind:'error',beforeWrite:true});
    expect(approve).toHaveBeenCalledTimes(2);
    expect(batch).not.toHaveBeenCalled();
  });
  it('同库同名但身份不同的独立目标可写，无法核实任一目标身份时停止并隐藏原始错误',async()=>{
    const {f,adapter,batch}=pair();
    const inputs=items.slice(0,2).map(item=>({...item,source:{...item.source,database:'copy'}}));
    const preview=()=>f.run({action:'preview',atomic:true,items:inputs,requestId:randomUUID()});
    let missing=false;
    Object.assign(adapter.capabilities!,{
      'sql.schema-session':async({table}:{table:string},work:(s:unknown)=>Promise<void>)=>{
        if (missing && table==='beta') throw Error('private-account');
        await work({inspect:async()=>({identity:'different-'+table,revision:'target-v1'})});
      },
    });
    expect(await preview()).toMatchObject({kind:'preview'});
    missing=true;
    const result=await preview();
    expect(result).toMatchObject({kind:'error',message:expect.stringContaining('来源与目标')});
    expect(JSON.stringify(result)).not.toContain('private-account');
    expect(batch).not.toHaveBeenCalled();
  });
  it('目标摘要异常或确认后同名重建，在驱动工作回调前停止，不信任客户端提供的版本',async()=>{
    const {batch,state,token,submit,approve,preview}=pair();
    const key=await token();
    await expect(submit(key,{digest:state.digest})).rejects.toThrow();
    approve.mockImplementationOnce(async()=>{state.digest='b'.repeat(64);});
    expect(await submit(key)).toMatchObject({kind:'error',beforeWrite:true});
    expect(batch).not.toHaveBeenCalled();
    state.digest='private-bad-digest';
    const result=await preview();
    expect(result.kind).toBe('error');
    expect(JSON.stringify(result)).not.toContain('private');
  });
  it('按行解决逐表无法处理的依赖，全部审批后进入一次事务，报告不包含数据或凭据',async()=>{
    const {f,token,submit,batch,written}=pair();
    expect(await f.run({action:'preview',items:items.slice(0,2),requestId:randomUUID()})).toMatchObject({kind:'error'});
    const key=await token();
    expect(batch).not.toHaveBeenCalled();
    const result=await submit(key);
    expect(result).toMatchObject({kind:'report',report:{atomic:true,checks:[
      {status:'committed',verifiedRows:2},{status:'committed',verifiedRows:1}]}});
    if(result.kind!=='report')throw Error();
    const json=f.batches.exportJson(f.tab,result.report.reportToken);
    expect(JSON.parse(json).atomic).toBe(true);
    expect(json).not.toMatch(/value|token|sample|digest|secret/);
    expect(written).toEqual([1,2,3]);
    expect(f.append).not.toHaveBeenCalled();
    await expect(submit(key)).rejects.toThrow();
    expect(batch).toHaveBeenCalledOnce();
  });
  it('真环、缺少能力、非布尔选项和确认阶段偷偷切换模式均拒绝',async()=>{
    const {f,token,submit,batch,adapter,preview}=pair();
    const key=await token();
    await expect(submit(key,{persist:true})).rejects.toThrow();
    await expect(submit(key,{atomic:false})).rejects.toThrow();
    await expect(f.run({action:'apply',token:key,confirmTables:['alpha','beta'],requestId:randomUUID()})).rejects.toThrow();
    f.data.set('alpha',[{id:1,value:2}]);
    expect(await preview()).toMatchObject({kind:'error',message:expect.stringContaining('循环')});
    f.data.set('alpha',[{id:1,value:null}]);
    Reflect.deleteProperty(adapter.capabilities!,'sql.verified-batch');
    expect(await preview()).toMatchObject({kind:'error',message:expect.stringContaining('连接器')});
    expect(batch).not.toHaveBeenCalled();
    expect(f.append).not.toHaveBeenCalled();
  });
  it.each(['source','refused','readonly','replace','gone','environment'])('批准过程中范围或权限变动 %s，整组未写',async how=>{
    const {approve,token,submit,batch,f,adapter}=pair();
    const key=await token();
    approve.mockImplementationOnce(async()=>{
      if (how==='source') f.data.set('beta',[{id:2,value:null}]);
      if (how==='refused') throw new ProductionDeclined();
      if (how==='readonly') f.config.readOnly=true;
      if (how==='environment') Object.assign(f.config,{productionDatabases:['copy']});
      if (how==='replace') f.flags.changed=true;
      if (how==='gone') Reflect.deleteProperty(adapter.capabilities!,'sql.verified-batch');
    });
    expect(await submit(key)).toMatchObject({kind:'error',beforeWrite:true});
    expect(batch).not.toHaveBeenCalled();
    expect(f.append).not.toHaveBeenCalled();
    await expect(submit(key)).rejects.toThrow();
  });
  it('先获取所有确认，再跨 128 行边界写入。主键全程保持唯一',async()=>{
    const {f,batch,preview,submit}=pair();
    f.data.set('alpha',Array.from({length:259},(_,i)=>({id:i+1,value:null})));
    f.data.set('beta',[{id:300,value:258}]);
    const p=await preview();
    if (p.kind!=='preview') throw Error(JSON.stringify(p));
    expect(p.preview.atomic?.first).toEqual([{table:'alpha',rows:259},{table:'beta',rows:1}]);
    const groups:number[][]=[];
    batch.mockImplementationOnce(async(_tables,work,verified)=>{
      await work(async (index,rows)=>{groups.push([index,rows.length,Number(rows[0].id)]);});
      verified();
    });
    const result=await submit(p.preview.token);
    expect(result).toMatchObject({kind:'report',report:{atomic:true,checks:[
      {status:'committed',verifiedRows:259},{status:'committed',verifiedRows:1}]}});
    expect(groups).toEqual([[0,128,1],[0,128,129],[0,3,257],[1,1,300]]);
  });
  it('窗口锁定后即使重新解锁，旧整批预览也不能获得审批或触发写入',async()=>{
    const {f,batch,approve}=pair();
    let epoch=5;
    const manager=new TransferBatches(f.registry,approve,undefined,undefined,()=>epoch);
    const run=(req:TransferBatchRequest)=>f.jobs.run(f.tab,req.requestId,
      job=>manager.run(f.tab,req,job,()=>{}));
    const result=await run({action:'preview',items:items.slice(0,2),atomic:true,requestId:randomUUID()});
    if (result.kind!=='preview') throw Error();
    epoch++;
    expect(await run({action:'apply',token:result.preview.token,confirmTables:['alpha','beta'],atomic:true,
      requestId:randomUUID()})).toMatchObject({kind:'error',beforeWrite:true});
    expect(batch).not.toHaveBeenCalled();
    expect(approve).not.toHaveBeenCalled();
  });
  it.each(['changed','omitted','repeated'])('事务内锁定的目标原值必须恰好核对一次 %s',async fault=>{
    const observed={id:1,value:'before'};
    const initial={action:'update' as const,before:observed};
    const f=fixture(undefined,async(req,produce,observe)=>{
      expect(req.preview).toBe(true);
      await produce(async()=>observe([initial]));
    });
    const commit=vi.fn();
    const batch:Write=async(_tables,work,verified)=>{
      await work(async(index,rows,observe)=>{
        if (index===0 || fault==='omitted')return;
        expect(rows).toEqual([{id:1,value:'private-value'}]);
        await observe([{...initial,before:fault==='changed'?{id:1,value:'private-drift'}:observed}]);
        if (fault==='repeated') await observe([initial]);
      });
      verified();
      commit();
    };
    Object.assign(f.registry.getSqlAdapter('dst').capabilities!,{'sql.verified-batch':driver(batch)});
    const p=await f.run({action:'preview',atomic:true,items:[items[0],{...items[1],mode:'update'}],
      requestId:randomUUID()});
    if (p.kind!=='preview') throw Error(JSON.stringify(p));
    const result=await f.run({action:'apply',token:p.preview.token,confirmTables:['alpha','beta'],
      atomic:true,requestId:randomUUID()});
    expect(result).toMatchObject({kind:'report',report:{atomic:true,checks:[
      {status:'failed',verifiedRows:null},{status:'failed',verifiedRows:null}]}});
    expect(JSON.stringify(result)).not.toContain('private');
    expect(commit).not.toHaveBeenCalled();
    expect(f.append).not.toHaveBeenCalled();
  });
  it.each(['fail','lost','silent'])('失败和未明确提交同一状态，不能以逐表方式重试 %s',async how=>{
    const {f,batch,submit,token}=pair();
    batch.mockImplementationOnce(async(_tables,work,verified)=>{
      if(how==='silent')return;
      await work(async()=>{});
      if(how==='lost')verified();
      throw Error('secret value');
    });
    const result=await submit(await token());
    if(result.kind!=='report')throw Error();
    expect(result.report.checks.map(c=>c.status)).toEqual(how==='fail'?['failed','failed']:['unknown','unknown']);
    expect(result.report.checks.every(c=>c.verifiedRows===null)).toBe(true);
    expect(JSON.stringify(result)).not.toContain('secret');
    await expect(f.run({action:'retry',requestId:randomUUID(),reportToken:result.report.reportToken})).rejects.toThrow();
  });
});

describe('按目标外键安排传输顺序',()=>{
  function mutual(approve?:()=>Promise<void>,merge?:SqlVerifiedMerge) {
    const f=fixture(approve,merge);
    f.relations.set('alpha',[fk('beta')]);
    f.relations.set('beta',[fk('alpha')]);
    f.data.set('alpha',[{id:11,value:22}]);
    f.data.set('beta',[{id:22,value:10}]);
    f.existing.set('copy.alpha',[{id:10,value:null}]);
    const preview=(request=items.slice(0,2))=>f.run({action:'preview',items:request,requestId:randomUUID()});
    const apply=(token:string,confirmTables=['beta','alpha'])=>f.run({action:'apply',token,confirmTables,requestId:randomUUID()});
    return {...f,preview,apply};
  }
  it('互指表只需等本次实际提供的父键，审批和写入顺序一致',async()=>{
    const f=mutual();
    const p=await f.preview();
    if(p.kind!=='preview')throw Error(JSON.stringify(p));
    expect(p.preview.tables).toMatchObject([
      {targetTable:'beta',satisfiedParents:['alpha'],dependsOn:[],verifiedReferences:1,externalParents:[]},
      {targetTable:'alpha',satisfiedParents:[],dependsOn:['beta'],verifiedReferences:1,externalParents:[]},
    ]);
    await expect(f.apply(p.preview.token,['alpha','beta'])).rejects.toThrow(/顺序/);
    expect(await f.apply(p.preview.token)).toMatchObject({kind:'report',report:{checks:[
      {targetTable:'beta',status:'committed'},{targetTable:'alpha',status:'committed'},
    ]}});
    expect(f.existing.get('copy.alpha')).toEqual([{id:10,value:null},{id:11,value:22}]);
    expect(f.existing.get('copy.beta')).toEqual([{id:22,value:10}]);
    f.tab.emit('destroyed');
  });
  it('空引用和双方已有的键可消除等待，保留分量外父表的普通顺序',async()=>{
    const f=mutual();
    f.data.set('alpha',[{id:11,value:21}]);
    f.existing.set('copy.beta',[{id:21,value:null}]);
    f.relations.set('alpha',[fk('beta'),fk('gamma')]);
    f.data.set('gamma',[{id:21,value:null}]);
    expect(await f.preview(items)).toMatchObject({kind:'preview',preview:{tables:[
      {targetTable:'beta',satisfiedParents:['alpha']},
      {targetTable:'gamma',satisfiedParents:[]},
      {targetTable:'alpha',satisfiedParents:['beta'],dependsOn:['gamma']},
    ]}});
    f.relations.set('alpha',[fk('beta')]);
    for (const name of ['alpha','beta']) f.data.set(name,[{id:1,value:null}]);
    f.existing.clear();
    const p=await f.preview();
    if(p.kind!=='preview')throw Error(JSON.stringify(p));
    expect(p.preview.tables).toMatchObject([
      {targetTable:'alpha',satisfiedParents:['beta'],verifiedReferences:0},
      {targetTable:'beta',satisfiedParents:['alpha'],verifiedReferences:0},
    ]);
    expect(await f.apply(p.preview.token,['alpha','beta'])).toMatchObject({kind:'report',report:{checks:[
      {status:'committed'},{status:'committed'},
    ]}});
    f.tab.emit('destroyed');
  });
  it('三表环按实需排序，同一父表的多个约束中任一个要等待就不可消除',async()=>{
    const f=mutual();
    f.data.set('beta',[{id:22,value:33}]);
    f.data.set('gamma',[{id:33,value:null}]);
    f.relations.set('beta',[fk('gamma')]);
    f.relations.set('gamma',[fk('alpha')]);
    expect(await f.preview(items)).toMatchObject({kind:'preview',preview:{tables:[
      {targetTable:'gamma',satisfiedParents:['alpha']},{targetTable:'beta',dependsOn:['gamma']},
      {targetTable:'alpha',dependsOn:['beta']},
    ]}});
    f.existing.set('copy.alpha',[{id:10,value:null}]);
    f.relations.set('gamma',[fk('alpha'),fk('alpha','copy','id')]);
    f.data.set('alpha',[{id:33,value:22}]);
    f.data.set('gamma',[{id:33,value:10}]);
    expect(await f.preview(items)).toMatchObject({kind:'error',message:expect.stringMatching(/循环/)});
    expect(f.append).not.toHaveBeenCalled();
    f.tab.emit('destroyed');
  });
  it('纯行顺序虽可交错但不能整表提交时，连无关表也不先写',async()=>{
    const f=mutual();
    f.data.set('alpha',[{id:10,value:null},{id:11,value:22}]);
    f.existing.clear();
    expect(await f.preview([items[2],items[0],items[1]])).toMatchObject({kind:'error',message:expect.stringMatching(/循环.*逐表/)});
    expect(f.append).not.toHaveBeenCalled();
    f.tab.emit('destroyed');
  });
  it.each(['missing','reverse','changed'])('审批时互指依据变化 %s，禁止静默换序或先写首表',async kind=>{
    const f=mutual(async()=>{
      if(kind==='missing') f.existing.clear();
      if(kind==='reverse') {
        f.data.set('alpha',[{id:11,value:null}]);
        f.data.set('beta',[{id:22,value:11}]);
      }
      if(kind==='changed') f.relations.set('beta',[]);
    });
    const p=await f.preview();
    if(p.kind!=='preview')throw Error(JSON.stringify(p));
    expect(await f.apply(p.preview.token)).toMatchObject({kind:'error',beforeWrite:true});
    expect(f.append).not.toHaveBeenCalled();
    f.tab.emit('destroyed');
  });
  it('审批期间已有父记录的唯一键被改动，即使主键没变也要整批停止',async()=>{
    const f=mutual(async()=>{ f.existing.set('copy.alpha',[{id:10,value:31}]); });
    f.existing.set('copy.alpha',[{id:10,value:30}]);
    f.relations.set('beta',[{...fk('alpha'),referencedColumn:'value'}]);
    f.data.set('beta',[{id:22,value:30}]);
    const p=await f.preview();
    if(p.kind!=='preview')throw Error(JSON.stringify(p));
    expect(await f.apply(p.preview.token)).toMatchObject({kind:'error',beforeWrite:true,message:expect.stringMatching(/父键/)});
    expect(f.append).not.toHaveBeenCalled();
    f.tab.emit('destroyed');
  });
  it('首次确认后停止，重试只把已提交的表作为批外父表，并重新读取已提交键',async()=>{
    let calls=0;
    const f=mutual(async()=>{ if(++calls===2) throw new ProductionDeclined(); });
    const p=await f.preview();
    if(p.kind!=='preview')throw Error(JSON.stringify(p));
    const result=await f.apply(p.preview.token);
    if(result.kind!=='report')throw Error('missing report');
    expect(result.report.checks.map(row=>row.status)).toEqual(['committed','not-run']);
    const retry=()=>f.run({action:'retry',reportToken:result.report.reportToken,requestId:randomUUID()});
    f.existing.delete('copy.beta');
    expect(await retry()).toMatchObject({kind:'error',message:expect.stringMatching(/父键/)});
    f.existing.set('copy.beta',[{id:22,value:10}]);
    const next=await retry();
    if(next.kind!=='preview')throw Error(JSON.stringify(next));
    expect(next.preview.tables).toMatchObject([
      {targetTable:'alpha',satisfiedParents:[],dependsOn:[],externalParents:['`copy`.`beta`']},
    ]);
    expect(await f.apply(next.preview.token,['alpha'])).toMatchObject({kind:'report',report:{checks:[
      {targetTable:'alpha',status:'committed'},
    ]}});
    expect(f.append.mock.calls.map(([req])=>req.table)).toEqual(['beta','alpha']);
    f.tab.emit('destroyed');
  });
  it('跳过的父行仍须实际存在，互指表不允许改写被引用的唯一键',async()=>{
    const f=mutual(undefined,async(req,produce,observe)=>{
      await produce(async()=>observe([{action:req.mode==='skip'?'skip':'update',before:{id:11,value:21}}]));
    });
    f.data.set('beta',[{id:22,value:11}]);
    const skip=[{...items[0],mode:'skip' as const},items[1]];
    expect(await f.preview(skip)).toMatchObject({kind:'error',message:expect.stringMatching(/父键/)});
    f.existing.set('copy.alpha',[{id:11,value:21}]);
    expect(await f.preview(skip)).toMatchObject({kind:'preview',preview:{tables:[
      {targetTable:'alpha',satisfiedParents:['beta']},{targetTable:'beta',satisfiedParents:['alpha']},
    ]}});
    f.relations.set('beta',[{...fk('alpha'),referencedColumn:'value'}]);
    f.data.set('beta',[{id:22,value:null}]);
    expect(await f.preview([{...items[0],mode:'update'},items[1]])).toMatchObject({
      kind:'error',message:expect.stringMatching(/修改.*父键/),
    });
    expect(f.append).not.toHaveBeenCalled();
    f.tab.emit('destroyed');
  });
  it('限定引用所在库，SQLite 表名仅折叠 ASCII，PostgreSQL 保留大小写',()=>{
    const order=(tables:TargetRelations[])=>transferOrder(transferGraph(tables),[]);
    const structure=(table:string,foreignKeys:ForeignKeyMeta[]=[])=>({
      table,database:'copy',foreignKeys,indexes:[],ddl:'',
      columns:[{name:'value',primaryKey:true,type:'int',nullable:false,defaultValue:null}],
    });
    const sqlite=(table:string,ref?:string)=>targetRelations('sqlite',structure(table,
      ref?[{...fk(ref),referencedColumn:'',referencedSchema:undefined}]:[]));
    expect(order([sqlite('line','CATALOg'),sqlite('catalog')])).toMatchObject([
      {targetTable:'catalog'},{targetTable:'line',dependsOn:['catalog']},
    ]);
    expect(order([sqlite('line','Ä'),sqlite('ä')])[0].externalParents).toEqual(['"main"."Ä"']);
    const pg=(table:string,keys:ForeignKeyMeta[]=[])=>targetRelations('postgresql',{...structure(table,keys),schema:'s'});
    expect(order([pg('line',[fk('Catalog','s'),fk('catalog','other"schema')]),pg('catalog')])[0])
      .toMatchObject({dependsOn:[],externalParents:['"other""schema"."catalog"','"s"."Catalog"']});
    const mysql=(table:string,keys:ForeignKeyMeta[]=[])=>targetRelations('mysql',structure(table,keys));
    expect(()=>order([mysql('line',[fk('Catalog')]),mysql('catalog')])).toThrow(/大小写/);
    expect(mysql('line',[fk('a'),fk('b')]).signature).toBe(mysql('line',[fk('b'),fk('a')]).signature);
  });
  it('多级、复合和库外同名父表不混淆，只接受新顺序并保留首表筛选',async()=>{
    const f=fixture();
    f.relations.set('alpha',[fk('beta'),fk('beta','copy','id'),fk('gamma','other')]);
    f.existing.set('other.gamma',[{id:1,value:1}]);
    f.relations.set('beta',[fk('gamma')]);
    const draft=items.map((item,i)=>({...item,source:{...item.source,table:'from_'+i},
      ...(!i && {filter:{whereClause:'id = 1',sortDirection:'ASC' as const,totalRows:1}})}));
    const result=await f.run({action:'preview',items:draft,requestId:randomUUID()});
    if (result.kind!=='preview') throw Error(JSON.stringify(result));
    const {token,tables}=result.preview;
    expect(tables).toMatchObject([
      {sourceTable:'from_2',targetTable:'gamma',dependsOn:[],externalParents:[]},
      {sourceTable:'from_1',targetTable:'beta',dependsOn:['gamma'],externalParents:[]},
      {sourceTable:'from_0',targetTable:'alpha',dependsOn:['beta'],externalParents:['`other`.`gamma`'],verifiedReferences:3},
    ]);
    await expect(f.apply(token)).rejects.toThrow(/顺序/);
    expect(f.append).not.toHaveBeenCalled();
    const done=await f.run({action:'apply',token,confirmTables:['gamma','beta','alpha'],requestId:randomUUID()});
    expect(done).toMatchObject({kind:'report',report:{checks:[
      {targetTable:'gamma',status:'committed',scope:'table'},
      {targetTable:'beta',status:'committed',scope:'table'},
      {targetTable:'alpha',status:'committed',scope:'matching'},
    ]}});
    expect(f.append.mock.calls.map(([req])=>req.table)).toEqual(['gamma','beta','alpha']);
    f.tab.emit('destroyed');
  });
  it('核对样本之外的每次引用，映射后的原值不能靠类型转换凑齐',async()=>{
    const f=fixture();
    f.relations.set('beta',[fk('alpha')]);
    const lines=Array.from({length:7},(_,i)=>({id:i+1,value:i===6?'1':1}));
    f.data.set('beta',lines);
    const inspect=()=>f.run({action:'preview',items,requestId:randomUUID()});
    expect(await inspect()).toMatchObject({kind:'error',message:expect.stringContaining('1 组父键无法匹配')});
    lines[6].value=1;
    expect(await inspect()).toMatchObject({kind:'preview',preview:{tables:[
      {verifiedReferences:0},{verifiedReferences:7},{verifiedReferences:0},
    ]}});
    const forged={...items[1],verifiedReferences:7};
    await expect(f.run({action:'preview',items:[items[0],forged],requestId:randomUUID()})).rejects.toThrow();
    f.tab.emit('destroyed');
  });
  it('生产确认期间末表源行改变，或其库外父键消失，第一张表也不得提交',async()=>{
    for(const change of ['source','parent']) {
      const f=fixture(async()=>{
        if(change==='parent') f.existing.clear();
        else f.data.set('gamma',[{id:1,value:'secret-value'}]);
      });
      f.relations.set('gamma',[fk('alpha','other')]);
      f.existing.set('other.alpha',[{id:1,value:1}]);
      const token=await f.preview();
      const result=await f.apply(token);
      expect(result).toMatchObject({kind:'error',beforeWrite:true,message:expect.stringContaining('父键')});
      expect(JSON.stringify(result)).not.toContain('secret-value');
      expect(f.append).not.toHaveBeenCalled();
      await expect(f.apply(token)).rejects.toThrow(/失效/);
      f.tab.emit('destroyed');
    }
  });
  it('更新父表唯一列时排除被替换的旧值，保留本批计划的新值',async()=>{
    const f=fixture(undefined,async(_req,produce,observe)=>{
      await produce(async()=>observe([{action:'update',before:{id:1,value:1}}]));
    });
    f.relations.set('beta',[{...fk('alpha'),referencedColumn:'value'}]);
    f.data.set('alpha',[{id:1,value:2}]);
    f.existing.set('copy.alpha',[{id:1,value:1}]);
    const inspect=()=>f.run({action:'preview',items:[{...items[0],mode:'update'},items[1]],requestId:randomUUID()});
    expect(await inspect()).toMatchObject({kind:'error',message:expect.stringContaining('父键')});
    f.data.set('beta',[{id:1,value:2}]);
    expect(await inspect()).toMatchObject({kind:'preview',preview:{tables:[{verifiedReferences:0},{verifiedReferences:1}]}});
    f.tab.emit('destroyed');
  });
  it('外部父表在预检或确认后不可读时，隐藏连接器原错并拒绝签发或写入',async()=>{
    const f=fixture(async()=>{f.flags.denied=true;});
    f.relations.set('gamma',[fk('alpha','other')]);
    f.existing.set('other.alpha',[{id:1,value:1}]);
    const token=await f.preview();
    const denied=await f.apply(token);
    expect(denied).toMatchObject({kind:'error',beforeWrite:true,message:expect.stringContaining('父键')});
    const rejected=await f.run({action:'preview',items,requestId:randomUUID()});
    expect(rejected).toMatchObject({kind:'error',message:expect.stringContaining('父键')});
    expect(JSON.stringify([denied,rejected])).not.toMatch(/private|token|sample/);
    expect(f.append).not.toHaveBeenCalled();
    f.tab.emit('destroyed');
  });
  it('新增行不能将省略的外键视为 NULL，也不能把来自不同父表的目录行拼成一个约束',async()=>{
    const f=fixture();
    const key=fk('alpha');
    const inspect=(child:TransferItem)=>f.run({action:'preview',items:[items[0],child],requestId:randomUUID()});
    f.relations.set('beta',[key]);
    expect(await inspect({...items[1],mapping:[items[1].mapping[0],{source:'value',target:null}]}))
      .toMatchObject({kind:'error',message:expect.stringContaining('父键')});
    f.relations.set('beta',[key,{...key,column:'id',referencedTable:'gamma'}]);
    expect(await inspect(items[1])).toMatchObject({kind:'error',message:expect.stringContaining('父键')});
    f.tab.emit('destroyed');
  });
  it('仅更新未找到的父行不能提供父键，跳过已有父行时按目标实际值核对',async()=>{
    let before:{id:number,value:number}|null=null;
    const f=fixture(undefined,async(_req,produce,observe)=>{
      await produce(async()=>observe([{action:'skip',before}]));
    });
    const inspect=(mode:'update'|'skip')=>f.run({action:'preview',requestId:randomUUID(),items:[{...items[0],mode},items[1]]});
    f.relations.set('beta',[{...fk('alpha'),referencedColumn:'value'}]);
    expect(await inspect('update')).toMatchObject({kind:'error',message:expect.stringContaining('父键')});
    before={id:1,value:8};
    f.existing.set('copy.alpha',[before]);
    expect(await inspect('skip')).toMatchObject({kind:'error',message:expect.stringContaining('父键')});
    f.data.set('beta',[{id:1,value:8}]);
    expect(await inspect('skip')).toMatchObject({kind:'preview',preview:{tables:[{counts:{skip:1}},{verifiedReferences:1}]}});
    f.tab.emit('destroyed');
  });
  it('第二张表审批时首表已经提交但父键消失，停止后续表，重试也要验证外部父键',async()=>{
    let n=0;
    const f=fixture(async()=>{if(++n===2) f.existing.clear();});
    for(const name of ['beta','gamma']) f.relations.set(name,[fk('alpha')]);
    const result=await f.apply(await f.preview());
    if(result.kind!=='report') throw Error('missing report');
    expect(result.report.checks.map(t=>t.status)).toEqual(['committed','failed','not-run']);
    expect(f.append).toHaveBeenCalledTimes(1);
    expect(await f.run({action:'retry',reportToken:result.report.reportToken,requestId:randomUUID()}))
      .toMatchObject({kind:'error',message:expect.stringContaining('父键')});
    f.tab.emit('destroyed');
  });
  it('候选表同等可用时保留添加顺序，拒绝在请求中伪造依赖',async()=>{
    const f=fixture();
    f.relations.set('alpha',[fk('gamma')]);
    const result=await f.run({action:'preview',items,requestId:randomUUID()});
    if(result.kind!=='preview')throw Error('missing preview');
    expect(result.preview.tables.map(t=>t.targetTable)).toEqual(['beta','gamma','alpha']);
    for(const key of ['dependsOn','externalParents','satisfiedParents']) {
      const forged={...items[0],[key]:[]};
      await expect(f.run({action:'preview',items:[forged,items[1]],requestId:randomUUID()})).rejects.toThrow();
    }
    f.tab.emit('destroyed');
  });
  it('跨表写入互相等待和缺失或畸形外键目录均在确认前拒绝',async()=>{
    const f=fixture();
    f.relations.set('beta',[fk('alpha')]);
    for (const [relations,expected] of [
      [[fk('beta')],/循环/],
      [undefined,/外键/],[[{...fk('beta'),referencedSchema:undefined}],/外键/],
      [[fk('')],/外键/],[[{...fk('beta'),referencedColumn:''}],/外键/],
    ] as const) {
      f.relations.set('alpha',relations);
      expect(await f.run({action:'preview',items,requestId:randomUUID()}))
        .toMatchObject({kind:'error',message:expect.stringMatching(expected)});
    }
    expect(f.append).not.toHaveBeenCalled();
    f.tab.emit('destroyed');
  });
  it('自引用反序长链按父行优先写入，保留源序样本，拒绝伪造排序',async()=>{
    const f=fixture();
    const chain=Array.from({length:2049},(_,i)=>({id:i+1,value:i===2048?null:i+2}));
    f.relations.set('alpha',[fk('alpha')]);
    f.data.set('alpha',chain);
    const result=await f.run({action:'preview',requestId:randomUUID(),items});
    if(result.kind!=='preview')throw Error(JSON.stringify(result));
    const {token,tables}=result.preview;
    expect(tables[0]).toMatchObject({selfReference:true,dependsOn:[],externalParents:[],verifiedReferences:2048,
      sample:chain.slice(0,5)});
    expect(tables[1]).toMatchObject({selfReference:false,verifiedReferences:0});
    const forged={action:'apply' as const,requestId:randomUUID(),token,confirmTables,order:[2,1]};
    await expect(f.run(forged)).rejects.toThrow();
    expect(await f.apply(token)).toMatchObject({kind:'report',report:{checks:[{verifiedRows:2049},{},{}]}});
    expect(f.existing.get('copy.alpha')).toEqual([...chain].reverse());
    expect(f.data.get('alpha')).toEqual(chain);
    f.tab.emit('destroyed');
  });
  it('自引用不允许直接自环、多层环、缺失父行或通过目标既有行形成新环',async()=>{
    const f=fixture(undefined,async(_req,produce,observe)=>{
      await produce(async()=>observe([{action:'update',before:{id:1,value:null}}]));
    });
    f.relations.set('alpha',[fk('alpha')]);
    const preview=(mode:'append'|'update'='append')=>f.single({...items[0],mode,action:'preview',requestId:randomUUID()});
    f.data.set('alpha',[{id:1,value:1}]);
    await expect(preview()).rejects.toThrow(/循环/);
    f.data.set('alpha',[{id:1,value:2},{id:2,value:3},{id:3,value:1}]);
    await expect(preview()).rejects.toThrow(/循环/);
    f.data.set('alpha',[{id:1,value:2}]);
    await expect(preview()).rejects.toThrow(/父键/);
    f.existing.set('copy.alpha',[{id:1,value:null},{id:2,value:3},{id:3,value:1}]);
    await expect(preview('update')).rejects.toThrow(/循环/);
    expect(f.append).not.toHaveBeenCalled();
    f.tab.emit('destroyed');
  });
  it('自引用在写事务开始后源序改变时，连第一批映射行都不交给写入器',async()=>{
    const f=fixture();
    f.relations.set('alpha',[fk('alpha')]);
    f.data.set('alpha',[{id:1,value:2},{id:2,value:null}]);
    const result=await f.single({...items[0],action:'preview',requestId:randomUUID()});
    const write=vi.fn(async()=>{});
    f.append.mockImplementationOnce(async(_params,produce)=>{
      f.data.get('alpha')!.reverse();
      await produce(write);
    });
    await expect(f.single({action:'apply',requestId:randomUUID(),token:result.preview!.token,confirmTable:'alpha'}))
      .rejects.toThrow(/源数据已变化/);
    expect(write).not.toHaveBeenCalled();
    f.tab.emit('destroyed');
  });
  it('同表重复约束各自计数，目标已有记录中与传输无关的环不阻塞',async()=>{
    const f=fixture();
    // Two independent constraints reference the same parent. A duplicate
    // edge must not duplicate the write and both checks must be counted.
    f.relations.set('alpha',[fk('alpha'),{...fk('alpha'),name:'also_parent'}]);
    f.existing.set('copy.alpha',[{id:9,value:null},{id:7,value:8},{id:8,value:7}]);
    f.data.set('alpha',[{id:1,value:2},{id:2,value:9}]);
    const plan=await f.single({...items[0],action:'preview',requestId:randomUUID()});
    expect(plan.preview).toMatchObject({selfReference:true,verifiedReferences:4,total:2});
    await f.single({action:'apply',token:plan.preview!.token,requestId:randomUUID(),confirmTable:'alpha'});
    expect(f.existing.get('copy.alpha')?.map(row=>row.id)).toEqual([9,7,8,2,1]);
    f.tab.emit('destroyed');
  });
  it('只更新目录名称时保留整组省略的父节点字段',async()=>{
    const f=fixture(undefined,async(req,produce,observe)=>{
      expect(req.fields).toEqual(['id','value']);
      await produce(async()=>observe([{action:'update',before:{id:1,value:'old'}}]));
    });
    const adapter=f.registry.getSqlAdapter('dst');
    const original=adapter.getTableStructure;
    adapter.getTableStructure=async(...args)=>{
      const table=await original(...args);
      return {...table,columns:[...table.columns,{name:'parent_id',primaryKey:false,type:'int',nullable:true,defaultValue:null}]};
    };
    f.relations.set('alpha',[fk('alpha','copy','parent_id')]);
    f.data.set('alpha',[{id:1,value:'new'}]);
    const plan=await f.single({...items[0],mode:'update',action:'preview',requestId:randomUUID()});
    expect(plan.preview).toMatchObject({selfReference:true,verifiedReferences:0,counts:{update:1}});
    expect(await f.single({action:'apply',token:plan.preview!.token,requestId:randomUUID(),confirmTable:'alpha'}))
      .toMatchObject({success:true,rowCount:1});
    f.tab.emit('destroyed');
  });
  it('自引用重排后逐行复核合并前的原值，行锁内的变化不得错配或写入',async()=>{
    let changed=false;
    const f=fixture(undefined,async(req,produce,observe)=>{
      await produce(async rows=>{
        if(!req.preview)expect(rows.map(r=>r.id)).toEqual([3,2,1]);
        await observe(rows.map(r=>({action:'update' as const,before:{id:r.id,value:!req.preview && changed && r.id===2?88:7}})));
      });
    });
    f.relations.set('alpha',[fk('alpha')]);
    f.data.set('alpha',[{id:1,value:2},{id:2,value:3},{id:3,value:null}]);
    for(changed of [false,true]){
      const result=await f.single({...items[0],mode:'update',action:'preview',requestId:randomUUID()});
      expect(result.preview).toMatchObject({selfReference:true,verifiedReferences:2,counts:{update:3}});
      const apply=f.single({action:'apply',requestId:randomUUID(),token:result.preview!.token,confirmTable:'alpha'});
      if(changed)await expect(apply).rejects.toThrow(/目标数据已变化/);
      else expect(await apply).toMatchObject({success:true,rowCount:3});
    }
    f.tab.emit('destroyed');
  });
  it('自引用更新不能把目标原有数值主键和来源文本主键当成两个节点来绕过循环检查',async()=>{
    const f=fixture(undefined,async(_req,produce,observe)=>{
      await produce(async()=>observe([{action:'update',before:{id:1,value:null}}]));
    });
    f.relations.set('alpha',[fk('alpha')]);
    f.data.set('alpha',[{id:'1',value:2}]);
    f.existing.set('copy.alpha',[{id:1,value:null},{id:2,value:1}]);
    await expect(f.single({...items[0],mode:'update',action:'preview',requestId:randomUUID()}))
      .rejects.toThrow(/类型|循环/);
    f.tab.emit('destroyed');
  });
  it('批内父表的更新不会将未实际写入的异型主键计作可用父键',async()=>{
    const f=fixture(undefined,async(_req,produce,observe)=>{
      await produce(async()=>observe([{action:'update',before:{id:1,value:'old'}}]));
    });
    f.relations.set('beta',[fk('alpha')]);
    f.data.set('alpha',[{id:'1',value:'new'}]);
    f.data.set('beta',[{id:2,value:'1'}]);
    f.existing.set('copy.alpha',[{id:1,value:'old'}]);
    expect(await f.run({action:'preview',requestId:randomUUID(),items:[{...items[0],mode:'update'},items[1]]}))
      .toMatchObject({kind:'error',message:expect.stringMatching(/父键.*类型/)});
    expect(f.append).not.toHaveBeenCalled();
    f.tab.emit('destroyed');
  });
  it('首次生产确认期间末表外键改变时整批零写入，原凭证不可复用',async()=>{
    const f=fixture(async()=>{f.relations.set('gamma',[fk('beta')]);});
    const token=await f.preview();
    expect(await f.apply(token)).toMatchObject({kind:'error',beforeWrite:true,message:expect.stringMatching(/重新预检/)});
    expect(f.append).not.toHaveBeenCalled();
    await expect(f.apply(token)).rejects.toThrow(/失效/);
    f.tab.emit('destroyed');
  });
  it('第二次审批期间父列漂移时停在该表，只允许重新预检尚未执行的表',async()=>{
    let approval=0;
    const f=fixture(async()=>{if (++approval===2) f.relations.set('beta',[{...fk('alpha'),referencedColumn:'value'}]);});
    f.relations.set('beta',[fk('alpha')]);
    const result=await f.apply(await f.preview());
    if(result.kind!=='report')throw Error('missing report');
    expect(result.report.checks.map(c=>c.status)).toEqual(['committed','failed','not-run']);
    expect(f.append).toHaveBeenCalledTimes(1);
    const retry={action:'retry' as const,requestId:randomUUID(),reportToken:result.report.reportToken};
    f.relations.set('gamma',[fk('alpha')]);
    expect(await f.run(retry)).toMatchObject({kind:'error'});
    f.relations.delete('gamma');
    expect(await f.run({...retry,requestId:randomUUID()})).toMatchObject({kind:'preview',preview:{tables:[
      {targetTable:'gamma',dependsOn:[],externalParents:[]},
    ]}});
    f.tab.emit('destroyed');
  });
});

describe('多表传输凭证和校验记录',()=>{
  it('仅凭通过回执检查的新表草稿预检单表，生产确认后再次核对，凭证不能重用',async()=>{
    const f=fixture();
    let changed=false;
    const claim=vi.fn();
    const verify=vi.fn(async()=>{if(changed)throw Error('private inside');});
    const approve=vi.fn(async()=>{changed=true;});
    const ticket=vi.fn(()=>({claim,verify}));
    const batch=new TransferBatches(f.registry,approve,ticket);
    const run=(req:TransferBatchRequest)=>f.jobs.run(f.tab,req.requestId,job=>batch.run(f.tab,req,job,()=>{}));
    const request={action:'preview-created' as const,items:items.slice(0,1),reportToken:'receipt',requestId:randomUUID()};
    await expect(run({action:'preview',items:request.items,requestId:randomUUID()})).rejects.toThrow();
    const preview=await run(request);
    if(preview.kind!=='preview')throw Error('missing preview');
    expect(ticket).toHaveBeenCalledWith(f.tab,'receipt',request.items);
    expect(approve).not.toHaveBeenCalled();
    const apply={action:'apply' as const,token:preview.preview.token,confirmTables:['alpha'],requestId:randomUUID()};
    expect(await run(apply)).toMatchObject({kind:'error',beforeWrite:true,message:expect.not.stringContaining('private')});
    expect(approve).toHaveBeenCalledTimes(1);
    expect(verify.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(claim).not.toHaveBeenCalled();
    expect(f.append).not.toHaveBeenCalled();
    await expect(run(apply)).rejects.toThrow(/失效/);
    f.tab.emit('destroyed');
  });
  it('拒绝缺失或未知的策略和在提交时追加的策略，缺少合并能力不能改为追加',async()=>{
    const f=fixture();
    const {mode,...withoutMode}=items[0];
    for (const item of [withoutMode,{...withoutMode,mode:'overwrite'}]) {
      await expect(f.single({action:'preview',requestId:randomUUID(),...item} as TransferRequest)).rejects.toThrow(/策略/);
      await expect(f.run({action:'preview',requestId:randomUUID(),items:[item as TransferItem,items[1]]})).rejects.toThrow(/策略/);
    }
    for (const mode of ['skip','update','upsert'] as const) {
      const item={...items[0],mode};
      await expect(f.single({action:'preview',requestId:randomUUID(),...item})).rejects.toThrow(/目标连接器/);
      expect(await f.run({action:'preview',requestId:randomUUID(),items:[item,items[1]]})).toMatchObject({
        kind:'error',message:expect.stringContaining('目标连接器'),
      });
    }
    const single=await f.single({action:'preview',requestId:randomUUID(),...items[0]});
    const injected={action:'apply' as const,requestId:randomUUID(),token:single.preview!.token,
      confirmTable:items[0].target.table,mode:'upsert'};
    await expect(f.single(injected)).rejects.toThrow();
    const batch={action:'apply' as const,requestId:randomUUID(),token:await f.preview(),confirmTables,mode:'upsert'};
    await expect(f.run(batch)).rejects.toThrow();
    expect(f.append).not.toHaveBeenCalled();
    f.tab.emit('destroyed');
  });
  it('目标连接器必须逐批返回与完整主键、映射列和预览策略相符的决定',async()=>{
    const observeOld={id:1,value:'old-private'};
    for (const bad of [
      undefined, [], [{action:'update',before:{...observeOld,id:2}}],
      [{action:'update',before:{id:1}}], [{action:'update',before:{...observeOld,other:'secret'}}],
      [{action:'unchanged',before:observeOld}], [{action:'insert',before:null}],
    ] as const) {
      const f=fixture(undefined,async (_req,produce,observe)=>{
        await produce(async()=>{ if (bad) await observe([...bad]); });
      });
      await expect(f.single({action:'preview',requestId:randomUUID(),...items[0],mode:'update'})).rejects.toThrow(/核对/);
      expect(f.append).not.toHaveBeenCalled();
    }
  });
  it('拒绝生产确认时当前表仍未执行，允许重新预检',async()=>{
    const approve=vi.fn(async()=>{}).mockRejectedValueOnce(new ProductionDeclined('cancel'));
    const f=fixture(approve);
    const result=await f.apply(await f.preview());
    if (result.kind!=='report') throw Error('missing report');
    expect(result.report.checks.map(c=>c.status)).toEqual(['not-run','not-run','not-run']);
    expect(f.append).not.toHaveBeenCalled();
    expect((await f.run({action:'retry',requestId:randomUUID(),reportToken:result.report.reportToken})).kind).toBe('preview');
  });
  it('预检凭证绑定窗口、目标和有效期，过期或改为只读时不追加',async()=>{
    vi.useFakeTimers({toFake:['Date','setTimeout','clearTimeout']});
    try {
      const f=fixture();
      const token=await f.preview();
      await expect(f.apply(token,owner())).rejects.toThrow(/失效/);
      vi.advanceTimersByTime(300_001);
      await expect(f.apply(token)).rejects.toThrow(/失效/);
      const second=await f.preview();
      f.config.readOnly=true;
      const result=await f.apply(second);
      expect(result).toMatchObject({kind:'report',report:{checks:[{status:'failed'},{status:'not-run'},{status:'not-run'}]}});
      expect(f.append).not.toHaveBeenCalled();
    } finally {vi.useRealTimers();}
  });
  it('拒绝扩大范围和混合目标库，过大样本阻止整个预检',async()=>{
    const f=fixture();
    const other={...items[1],target:{...items[1].target,database:'other'}};
    await expect(f.run({action:'preview',requestId:randomUUID(),items:[items[0],other]})).rejects.toThrow(/范围/);
    const legacy={...items[1],overwrite:true};
    await expect(f.run({action:'preview',requestId:randomUUID(),items:[items[0],legacy]})).rejects.toThrow(/范围/);
    f.flags.large=true;
    expect(await f.run({action:'preview',requestId:randomUUID(),items})).toMatchObject({kind:'error',message:expect.stringContaining('4 MiB')});
    expect(f.append).not.toHaveBeenCalled();
  });
  it('提交结果未知时立即停止，不重试该表，换连接后不能续传',async()=>{
    const f=fixture();
    f.flags.lost=true;
    const result=await f.apply(await f.preview());
    if (result.kind!=='report') throw Error('missing report');
    const {reportToken,checks}=result.report;
    expect(checks.map(c=>c.status)).toEqual(['committed','unknown','not-run']);
    expect(f.append).toHaveBeenCalledTimes(2);
    const json=f.batches.exportJson(f.tab,reportToken);
    expect(json).not.toMatch(/private|sample|token|src|dst/);
    const retry={action:'retry' as const,requestId:randomUUID(),reportToken};
    const injected={...retry,items};
    await expect(f.run(injected)).rejects.toThrow(/范围/);
    f.flags.changed=true;
    expect((await f.run(retry)).kind).toBe('error');
    f.tab.emit('did-navigate');
    expect(()=>f.batches.exportJson(f.tab,reportToken)).toThrow(/失效/);
  });
  it('单表成功后导出受限校验记录，不暴露样本和令牌',async()=>{
    const f=fixture();
    const single=new TableTransfers(f.registry,(owner,proof)=>f.batches.recordSingle(owner,proof));
    const result=await f.jobs.run(f.tab,randomUUID(),job=>single.run(f.tab,{action:'preview',requestId:randomUUID(),...items[0]},job));
    const done=await f.jobs.run(f.tab,randomUUID(),job=>single.run(f.tab,{
      action:'apply',token:result.preview!.token,confirmTable:'alpha',requestId:randomUUID(),
    },job));
    const json=f.batches.exportJson(f.tab,done.reportToken!);
    expect(JSON.parse(json)).toMatchObject({version:2,checks:[{
      sourceTable:'alpha',targetTable:'alpha',scope:'table',mode:'append',
      counts:{insert:1,update:0,skip:0,unchanged:0},expectedRows:1,verifiedRows:1,status:'committed',
    }]});
    expect(json).not.toMatch(/private|sample|token/);
    f.tab.emit('destroyed');
  });
  it('连接器未消费经核对的源批次时禁止签发成功记录',async()=>{
    const f=fixture();
    f.append.mockResolvedValueOnce(undefined);
    const result=await f.apply(await f.preview());
    if (result.kind!=='report') throw Error('missing report');
    expect(result.report.checks.map(c=>c.status)).toEqual(['unknown','not-run','not-run']);
    expect(result.report.checks.every(c=>c.verifiedRows===null)).toBe(true);
    f.tab.emit('destroyed');
  });
});

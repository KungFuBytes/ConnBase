import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { WebContents } from 'electron';
import { describe,expect,it,vi } from 'vitest';
import type { SqlRowStream, SqlVerifiedAppend, SqlVerifiedMerge } from '../sdk/adapter';
import type { ConnectionRegistry } from '../src/main/drivers/registry';
import { IoJobs } from '../src/main/io/jobs';
import { TableTransfers } from '../src/main/io/transfer';
import { TransferBatches } from '../src/main/io/transferBatch';
import { ProductionDeclined } from '../src/main/ipc/production';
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
  const flags={lost:false,changed:false,large:false};
  const getTableStructure=async(database:string,table:string)=>({database,table,columns:[
    {name:'id',primaryKey:true},{name:'value',primaryKey:false},
  ]});
  const read:SqlRowStream=async (_req,push)=>push([{id:1,value:flags.large?'x'.repeat(4*1024*1024):'private-value'}]);
  const append=vi.fn<SqlVerifiedAppend>(async (req,produce)=>{
    await produce(async()=>{});
    if (flags.lost && req.table==='beta') throw Error('提交结果未知：private-error');
  });
  const src={getTableStructure,capabilities:{'sql.stream-rows':read}};
  const dst={getTableStructure,capabilities:{'sql.stream-rows':async()=>{},'sql.verified-append':append,'sql.verified-merge':merge}};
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
  return {run,preview,apply,append,flags,config,batches,tab,registry,jobs,single};
}

describe('多表传输凭证和校验记录',()=>{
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

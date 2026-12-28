import { createHash, randomUUID } from 'node:crypto';
import type { WebContents } from 'electron';
import type { SqlBatch, SqlPush } from '../../../sdk/adapter';
import type { TransferMapping, TransferRequest, TransferResult, TransferTable } from '../../shared/types/transfer';
import type { ColumnMeta } from '../../shared/types/database';
import type { ConnectionRegistry } from '../drivers/registry';
import type { IoJob } from './jobs';
import { tableReader } from './tableReader';

type Preview = Extract<TransferRequest,{action:'preview'}>;
type Plan = {
  owner: WebContents; req: Preview; source: object; target: object; signature: string;
  digest: string; total: number; release: () => void;
};
const changed = '连接、结构或源数据已变化，请重新预览。';

function checkTable(table: TransferTable) {
  if (!table || [table.connectionId,table.database,table.table,...(table.schema===undefined?[]:[table.schema])]
    .some(name=>typeof name!=='string'||!name||name.includes('\0'))) throw Error('请指定有效的连接、库和表。');
}

function checkMapping(mapping: TransferMapping[], source: ColumnMeta[], target: ColumnMeta[]) {
  const keys = target.filter(c=>c.primaryKey).map(c=>c.name);
  const sources = new Map(source.map(c=>[c.name,c]));
  const targets = new Map(target.map(c=>[c.name,c]));
  if (!keys.length || !source.some(c=>c.primaryKey)) throw Error('两张表都需要完整主键。');
  if (sources.size !== source.length || targets.size !== target.length || !Array.isArray(mapping) ||
      mapping.length!==source.length || new Set(mapping.map(m=>m.source)).size!==source.length) {
    throw Error('每个来源字段必须明确映射或跳过一次。');
  }
  const pairs: {from:string; to:ColumnMeta}[]=[];
  for (const m of mapping) {
    const from=sources.get(m?.source);
    if (!from || Object.keys(m).some(k=>k!=='source'&&k!=='target')) throw Error('字段映射无效。');
    if (m.target===null && !from.primaryKey) continue;
    const to=m.target!==null && targets.get(m.target);
    if (!to || from.primaryKey!==to.primaryKey || pairs.some(p=>p.to.name===m.target)) {
      throw Error('请将主键一一映射到目标主键，目标字段不能重复。');
    }
    pairs.push({from:from.name,to});
  }
  const fields=pairs.map(p=>p.to.name);
  for (const col of target) {
    if (!fields.includes(col.name) && (col.primaryKey || (!col.autoIncrement && !col.nullable && col.defaultValue===null))) {
      throw Error('缺少目标表主键或必填字段「'+col.name+'」。');
    }
  }
  const map = (rows:SqlBatch, start:number) => rows.map((row,i)=>Object.fromEntries(pairs.map(({from,to})=>{
    const v = row[from];
    const valid = v===null ? !to.primaryKey && to.nullable :
      typeof v==='boolean' || (typeof v==='string' && !v.includes('\0')) ||
      (typeof v==='number' && Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v)));
    if (!valid) throw Error('第 '+(start+i+1)+' 行字段「'+from+'」不能无损传输。');
    return [to.name,v];
  })));
  return {keys,fields,map};
}

export class TableTransfers {
  private plans = new Map<string,Plan>();
  constructor(private registry: ConnectionRegistry) {}

  async run(owner: WebContents, input: TransferRequest, job: IoJob): Promise<TransferResult> {
    const {registry} = this;
    const {signal,progress} = job;
    let plan: Plan | undefined;
    let req: Preview;
    if (input.action==='apply') {
      plan=this.plans.get(input.token);
      if (!plan || plan.owner!==owner) throw Error('预览已失效，请重新预览。');
      if (input.confirmTable!==plan.req.target.table ||
          Object.keys(input).some(k=>!['action','token','requestId','confirmTable'].includes(k))) {
        throw Error('请确认目标表名再传输。');
      }
      plan.release();
      req=plan.req;
    } else if (input.action==='preview' && Object.keys(input).every(k=>
      ['requestId','action','source','target','mapping','filter'].includes(k))) req=structuredClone(input);
    else throw Error('传输操作无效。');
    const {source,target,filter,mapping}=req;
    checkTable(source);
    checkTable(target);
    if (source.connectionId===target.connectionId) throw Error('请选择其他连接作为目标。');
    const src=registry.getSqlAdapter(source.connectionId);
    const dst=registry.getSqlAdapter(target.connectionId);
    const origin=registry.getSession(source.connectionId);
    const dest=registry.getSession(target.connectionId);
    const append=dst.capabilities?.['sql.verified-append'];
    if (dest.config.readOnly) throw Error('目标连接为只读。');
    if (![origin,dest].every(s=>['mysql','postgresql','sqlite'].includes(s.config.type)) ||
        typeof src.capabilities?.['sql.stream-rows']!=='function' || typeof append!=='function') {
      throw Error('请使用支持流式读取和事务追加的 MySQL、PostgreSQL 或 SQLite 连接器。');
    }
    const check = () => {
      signal.throwIfAborted();
      if (owner.isDestroyed() || src!==registry.getSqlAdapter(source.connectionId) ||
          dst!==registry.getSqlAdapter(target.connectionId) || registry.getSession(target.connectionId).config.readOnly ||
          (plan && (src!==plan.source || dst!==plan.target))) throw Error(changed);
    };
    check();
    const [a,b]=await Promise.all([
      src.getTableStructure(source.database,source.table,source.schema),
      dst.getTableStructure(target.database,target.table,target.schema),
    ]);
    check();
    const signature=JSON.stringify([a.columns,b.columns,origin.config.env,dest.config.env]);
    if (plan && signature!==plan.signature) throw Error(changed);
    const {keys,fields,map}=checkMapping(mapping,a.columns,b.columns);
    const read=tableReader(registry,source,a.columns,filter);
    const sample:SqlBatch=[];
    const hash=createHash('sha256');
    let count=0;
    const produce=async (push?:SqlPush)=>{
      await read(async batch=>{
        check();
        const rows=map(batch,count);
        for (const row of rows) hash.update(JSON.stringify(row)+'\n');
        if (push) await push(rows);
        else if (sample.length<5) sample.push(...rows.slice(0,5-sample.length));
        count+=rows.length;
        progress(push?'write':'preview',count,plan?.total??filter?.totalRows);
      },signal);
      check();
      if (!count) throw Error('传输范围没有数据。');
      if (plan) {
        if (count!==plan.total || hash.digest('hex')!==plan.digest) throw Error(changed);
        progress('commit',count,count);
      }
    };
    if (plan) {
      try {
        await append({database:target.database,schema:target.schema,table:target.table,fields,keys},produce,signal);
      } catch(error) {
        if (signal.aborted) signal.throwIfAborted();
        if (error instanceof Error && error.message===changed) throw error;
        if (error instanceof Error && error.message.startsWith('提交结果未知')) throw error;
        // Never forward SQL, key values, or driver connection strings to the renderer.
        throw Error('传输未完成。请检查目标表主键或唯一键冲突、触发器、字段类型、权限和连接状态后重新预览。');
      }
      return {success:true,rowCount:count};
    }
    await produce();
    if (this.plans.size>=8) this.plans.values().next().value?.release();
    const token=randomUUID();
    const release=()=>{
      clearTimeout(timer);
      owner.removeListener('destroyed',release);
      owner.removeListener('did-navigate',release);
      owner.removeListener('render-process-gone',release);
      this.plans.delete(token);
    };
    const timer=setTimeout(release,300_000);
    timer.unref();
    owner.once('destroyed',release);
    owner.once('did-navigate',release);
    owner.once('render-process-gone',release);
    this.plans.set(token,{owner,req,source:src,target:dst,signature,digest:hash.digest('hex'),total:count,release});
    return {success:true,preview:{token,total:count,sample}};
  }
}

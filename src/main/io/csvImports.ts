import {randomUUID} from 'node:crypto';
import {basename,extname} from 'node:path';
import type {WebContents} from 'electron';
import type {SqlPush} from '../../../sdk/adapter';
import type {CsvStreamRequest,ImportPreview,ImportResult} from '../../shared/types/workspace';
import type {TransferTable} from '../../shared/types/transfer';
import {checkCsvMapping,mapCsvRow} from '../../shared/utils/importMapping';
import type {ConnectionRegistry} from '../drivers/registry';
import {ProductionDeclined} from '../ipc/production';
import {CsvInputError,scanCsv} from './csvStream';
import type {IoJob} from './jobs';
import {checkSqliteSource} from './sqliteComparison';

type Plan={
  owner:WebContents; epoch:number; session:object; adapter:object; route:string; signature:string;
  file:string; digest:string; total:number; fields:string[]; expires:number; release:()=>void;
};
type Target=Pick<ConnectionRegistry,'getSession'|'getSqlAdapter'>;
class CsvFailure extends Error {}
class MappingFailure extends CsvFailure {}
const expired='文件、连接或目标表已变化，请重新预览。';
const unknownCommit='提交结果未知，请先核对目标表，不要重复提交。';
function requireCsv(ok:unknown,message=expired):asserts ok {
  if(!ok) throw new CsvFailure(message);
}
function targetOf(req:CsvStreamRequest):TransferTable {
  const fields=['action','requestId','connectionId','database','schema','tableOrCollection','dbType','format'];
  if(req.action!=='preview') fields.push('token');
  if(req.action==='apply') fields.push('mapping');
  const {connectionId,database,schema,tableOrCollection:table,dbType}=req;
  requireCsv(['preview','apply','discard'].includes(req.action) && req.format==='csv' &&
    ['mysql','postgresql','sqlite'].includes(dbType) && Object.keys(req).every(k=>fields.includes(k)) &&
    (schema===undefined || dbType==='postgresql') &&
    [connectionId,database,table,...(schema===undefined?[]:[schema])].every(n=>
      typeof n==='string' && !!n.trim() && n.length<=512 && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(n)),
    '请指定可写的 MySQL、PostgreSQL 或 SQLite 表。');
  return {connectionId,database,table,...(schema!==undefined && {schema})};
}

export class CsvImports {
  private readonly plans=new Map<string,Plan>();
  constructor(private registry:Target,private pick:()=>Promise<string|undefined>,
    private approve:(target:TransferTable,total:number)=>Promise<void>) {}

  private remember(plan:Omit<Plan,'release'>,token:string=randomUUID()) {
    requireCsv(this.plans.size<8,'未完成的预览过多，请先关闭其他导入窗口。');
    const {owner}=plan;
    const release=()=>{
      this.plans.delete(token);
      clearTimeout(timer);
      owner.removeListener('destroyed',release);
      owner.removeListener('did-navigate',release);
      owner.removeListener('render-process-gone',release);
    };
    requireCsv(plan.expires>Date.now());
    const timer=setTimeout(release,plan.expires-Date.now());
    timer.unref();
    this.plans.set(token,{...plan,release});
    owner.once('destroyed',release);
    owner.once('did-navigate',release);
    owner.once('render-process-gone',release);
    return token;
  }

  async run(owner:WebContents,input:CsvStreamRequest,job:IoJob,epoch:number,guard:()=>void):Promise<ImportResult> {
    const {signal,progress}=job;
    let reserved:Plan|undefined;
    let committing=false;
    try {
      const req=structuredClone(input);
      const target=targetOf(req);
      const {connectionId:id,database,table,schema}=target;
      const route=JSON.stringify([req.dbType,target]);
      const plan=req.action==='preview'?undefined:this.plans.get(req.token);
      if(req.action!=='preview') {
        requireCsv(plan && plan.owner===owner && plan.epoch===epoch && plan.route===route);
        plan.release();
        if(req.action==='discard') return {success:true};
        requireCsv(plan.expires>Date.now());
        reserved=plan;
      }
      const session=this.registry.getSession(id);
      const adapter=this.registry.getSqlAdapter(id);
      const append=adapter.capabilities?.['sql.verified-append'];
      const check=()=>{
        signal.throwIfAborted();
        guard();
        requireCsv(!owner.isDestroyed() && this.registry.getSession(id)===session &&
          this.registry.getSqlAdapter(id)===adapter && session.config.type===req.dbType && !session.config.readOnly &&
          (!plan || (plan.session===session && plan.adapter===adapter)));
      };
      check();
      requireCsv(typeof append==='function','请安装支持事务追加和逐批回读的连接器。');
      const inspect=async()=>{
        check();
        if(req.dbType==='sqlite'){
          // The registry excludes local file paths. Verify the visible name with the
          // running connector, which owns exactly one SQLite main database.
          const catalog=adapter.capabilities?.['sql.catalog-search'];
          requireCsv(typeof catalog==='function','请更新 SQLite 连接器以核对目标库。');
          const names=await catalog({action:'databases'},signal);
          requireCsv(names.kind==='names' && names.names.length===1 &&
            (database==='main' || database===names.names[0]));
          const stream=adapter.capabilities?.['sql.stream-rows'];
          requireCsv(adapter.capabilities?.['sql.committed-stream'] && typeof stream==='function',
            '请更新 SQLite 连接器并重新连接。');
          await checkSqliteSource(adapter,target,signal);
          await stream({database,sql:'SELECT 1 AS ready',fields:['ready'],requireCommitted:true},async()=>{},signal);
        }
        const info=await adapter.getTableStructure(database,table,schema);
        check();
        const {columns}=info;
        requireCsv(info.database===database && info.table===table &&
          info.schema===(schema??(req.dbType==='postgresql'?'public':undefined)));
        requireCsv(columns.length>0 && columns.length<=1024 && columns.some(c=>c.primaryKey) &&
          new Set(columns.map(c=>c.name)).size===columns.length,'请选择有主键且列定义明确的表。');
        const signature=JSON.stringify([columns,info.indexes,info.foreignKeys,session.config.env]);
        requireCsv(!plan || signature===plan.signature);
        return {signature,columns};
      };
      const {signature,columns}=await inspect();
      const reporter=(phase:'preview'|'write')=>{
        let last=0;
        return (count:number,total?:number)=>{
          if(!last || count===total || Date.now()-last>=100){
            progress(phase,count,total);
            last=Date.now();
          }
        };
      };
      if(req.action==='preview'){
        const file=await this.pick();
        check();
        if(!file) return {success:false,canceled:true};
        requireCsv(extname(file).toLowerCase()==='.csv','请选择 UTF-8 CSV 文件。');
        const sample:ImportPreview['sample']=[];
        let count=0;
        const report=reporter('preview');
        const {digest,fields,total}=await scanCsv(file,signal,async batch=>{
          if(sample.length<5) sample.push(...batch.slice(0,5-sample.length));
          count+=batch.length;
          report(count);
        },check);
        check();
        requireCsv(total>0,'CSV 中没有可追加的数据行。');
        progress('preview',total,total);
        const token=this.remember({file,digest,total,fields,signature,owner,epoch,route,session,adapter,
          expires:Date.now()+10*60_000});
        return {success:true,filePath:basename(file),preview:{token,total,sample,columns,
          mapping:fields.map(source=>({source,conversion:'preserve',target:columns.some(c=>c.name===source)?source:''}))}};
      }
      requireCsv(plan && req.action==='apply');
      const {mapping}=req;
      requireCsv(Array.isArray(mapping) && mapping.length===plan.fields.length && mapping.every(m=>m &&
        typeof m.source==='string' && (typeof m.target==='string'||m.target===null) && typeof m.conversion==='string' &&
        Object.keys(m).length===3 && ['source','target','conversion'].every(k=>Object.hasOwn(m,k))));
      let shape:ReturnType<typeof checkCsvMapping>;
      try { shape=checkCsvMapping(mapping,plan.fields,columns); }
      catch(error){throw new MappingFailure((error as Error).message);}
      const {keys,fields}=shape;
      const verify=async(push?:SqlPush)=>{
        let count=0;
        const report=reporter(push?'write':'preview');
        const data=await scanCsv(plan.file,signal,async(batch,header)=>{
          check();
          requireCsv(header.length===plan.fields.length && header.every((h,i)=>h===plan.fields[i]));
          let values;
          try { values=batch.map(row=>mapCsvRow(row,mapping,columns,keys)); }
          catch(error) {
            if(push) throw new CsvFailure(expired);
            throw new MappingFailure((error as Error).message);
          }
          if(push) {
            try {await push(values);}
            catch {
              signal.throwIfAborted();
              throw new CsvFailure('第 '+batch[0].position+' 至 '+batch[batch.length-1].position+
                ' 行所在批次未通过写入或回读校验，请检查键冲突、字段类型和约束。');
            }
          }
          check();
          count+=batch.length;
          report(count,plan.total);
        },check);
        check();
        requireCsv(data.digest===plan.digest && data.total===plan.total && count===plan.total);
      };
      // Preflight has no writes. Only a correctable mapping failure can reuse the file grant.
      await verify();
      check();
      await this.approve(target,plan.total);
      await inspect();
      check();
      let producing=false;
      await append({database,schema,table,keys,fields},async push=>{
        requireCsv(!producing && typeof push==='function');
        producing=true;
        await verify(push);
        check();
        progress('commit',plan.total,plan.total);
        committing=true;
      },signal);
      requireCsv(committing,unknownCommit);
      return {success:true,importedCount:plan.total};
    } catch(error) {
      if(committing) return {success:false,error:unknownCommit};
      if(signal.aborted || error instanceof ProductionDeclined) return {success:false,canceled:true};
      if(error instanceof MappingFailure && reserved && !owner.isDestroyed()) {
        // Restore the same token without letting overlapping apply calls use it.
        try {
          guard();
          if(this.registry.getSession(input.connectionId)===reserved.session &&
              this.plans.size<8 && input.action==='apply') {
            this.remember(reserved,input.token);
            return {success:false,canRemap:true,error:error.message};
          }
        } catch { /* The authorized workspace is no longer available. */ }
        return {success:false,error:expired};
      }
      return {success:false,error:error instanceof CsvFailure || error instanceof CsvInputError ? error.message :
        '无法完成严格追加，请核对连接、目标表、权限、触发器及事务状态。'};
    }
  }
}

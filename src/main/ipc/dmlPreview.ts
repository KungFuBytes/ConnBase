import { assertReadOnlySql } from '../../../sdk/readOnlySql';
import type { DmlPreview, DmlPreviewRequest } from '../../shared/types/dmlPreview';
import type { HistoryEntry } from '../../shared/types/workspace';
import { qualifyTable, quoteIdent } from '../../shared/utils/sqlUtils';
import type { ConnectionRegistry } from '../drivers/registry';
import { parseDml } from './dmlStatement';
import { bindParameters } from '../../shared/utils/sqlParameters';
import { isProduction } from '../../shared/utils/production';

interface Guard {
  check:()=>void;
  approve:(target:string)=>Promise<boolean>;
  audit:(event:Omit<HistoryEntry,'id'|'executedAt'>)=>void;
}

const cancelled='已取消影响预览。';
const failed='只读影响查询失败，请核对列类型、权限和窗口函数支持。';

function trimValue(value:unknown):string|null {
  if (value===null) return null;
  if (typeof value!=='string') throw Error(failed);
  const chars=Array.from(value);
  return chars.length>512 ? chars.slice(0,512).join('')+'…' : value;
}

/** Only generated SELECT reaches executeQuery. No DML, temporary writes or transaction probes. */
export async function previewDml(registry:ConnectionRegistry, req:DmlPreviewRequest, guard:Guard, signal?:AbortSignal):Promise<DmlPreview> {
  if (!req || typeof req.connectionId!=='string' || typeof req.requestId!=='string' || !req.requestId) throw Error('预览参数不完整。');
  const {connectionId,database}=req;
  const {config}=registry.getSession(connectionId);
  const dialect=config.type;
  if (dialect!=='mysql' && dialect!=='postgresql' && dialect!=='sqlite') throw Error('当前连接器不支持单表影响预览。');
  const adapter=registry.getSqlAdapter(connectionId);
  const {kind,table,schema,conditions,assignments}=parseDml(req,dialect);
  const production=isProduction(config,database);
  const target=[database,schema,table].filter(Boolean).join('.');
  const start=Date.now();
  const validate=()=>{
    guard.check();
    if (signal?.aborted || registry.getSqlAdapter(connectionId)!==adapter) throw Error(cancelled);
  };
  validate();
  if (production && !await guard.approve(config.name+' / '+target)) throw Error(cancelled);
  validate();
  let status:HistoryEntry['status']='error';
  let matched:number|undefined;
  try {
    const structure=await adapter.getTableStructure(database,table,schema)
      .catch(()=>{throw Error('无法读取目标表结构。');});
    validate();
    const meta=new Map(structure.columns.map(c=>[c.name,c]));
    const pk=structure.columns.filter(c=>c.primaryKey).map(c=>c.name);
    const names=[...new Set([...pk,...assignments.keys(),...conditions.map(c=>c.name)])];
    if (!meta.size || names.some(n=>!meta.has(n))) throw Error('请核对表名、列名和大小写。');
    if (names.length>24) throw Error('预览最多同时核对 24 列。');
    if (kind==='DELETE') {
      for (const col of structure.columns) {
        if (names.length>=24) break;
        if (!names.includes(col.name)) names.push(col.name);
      }
    }
    const q=(n:string)=>quoteIdent(n,dialect);
    const columns=names.map(name=>({
      name,primaryKey:pk.includes(name),
      ...(assignments.has(name) ? {proposed:trimValue(assignments.get(name)!.display)} : {}),
    }));
    const projections=columns.map(({name},idx)=>{
      const type=meta.get(name)!.type;
      const col=q(name);
      const plain='SUBSTR(CAST('+col+' AS '+(dialect==='mysql'?'CHAR':'TEXT')+'), 1, 513)';
      const projected=dialect==='sqlite' ? "CASE WHEN typeof("+col+") = 'blob' THEN '[binary]' ELSE "+plain+' END'
        : /\b(?:blob|longblob|mediumblob|tinyblob|binary|varbinary|bytea)\b/i.test(type)
          ? "CASE WHEN "+col+" IS NULL THEN NULL ELSE '[binary]' END" : plain;
      return projected+' AS cb_'+idx;
    });
    const where=conditions.map(c=>q(c.name)+' '+c.operator+' '+c.literal).join(' AND ');
    const query='SELECT COUNT(*) OVER() AS cb_total, '+ projections.join(', ') +
      ' FROM '+qualifyTable(table,dialect,database,schema) +
      (where ? ' WHERE '+where : '') +
      (pk.length ? ' ORDER BY '+pk.map(q).join(', ') : '')+' LIMIT 20';
    const predicates=req.params.filter(p=>conditions.some(c=>c.literal===':'+p.name));
    const bound=predicates.length?bindParameters(query,dialect,predicates):undefined;
    const execute=adapter.capabilities?.['sql.bound-query'];
    if(bound && typeof execute!=='function') throw Error('请安装支持原生参数绑定的连接器后再预览。');
    assertReadOnlySql(bound?.sql??query,dialect);
    validate();
    const response=await (bound?execute!(bound.sql,bound.values,database,signal):adapter.executeQuery(query,database,signal))
      .catch(()=>{throw Error(signal?.aborted ? cancelled : failed);});
    validate();
    const result=response.results[0];
    if (response.hasError || response.results.length!==1 || result.error || result.cancelled ||
        result.rows.length>20 || result.columns.length!==columns.length+1) throw Error(failed);
    const total=result.rows.length ? Number(result.rows[0].cb_total) : 0;
    if (!Number.isSafeInteger(total) || total<0 || result.rows.length!==Math.min(total,20)) throw Error(failed);
    const rows=result.rows.map(r=>{
      if (Number(r.cb_total)!==total) throw Error(failed);
      return names.map((_,i)=>trimValue(r['cb_'+i]));
    });
    status='success';
    matched=total;
    return {kind,target,production,readOnly:!!config.readOnly,unfiltered:!where,matched,rows,columns,
      omittedColumns:structure.columns.length-columns.length};
  } finally {
    guard.check();
    guard.audit({
      connectionId,connectionName:config.name,dbType:dialect,database,
      statement:'-- 只读影响预览 · '+(production?'生产环境 · ':'')+kind+' · '+target,
      rowCount:matched,durationMs:Date.now()-start,status:signal?.aborted?'cancelled':status,
    });
  }
}

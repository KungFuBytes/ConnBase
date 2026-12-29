import { assertReadOnlySql } from '../../../sdk/readOnlySql';
import { snapshotLimits } from '../../shared/types/pluginSnapshot';
import type { ScriptResult } from '../../shared/types/pluginScript';
import { comparisonTable } from '../../shared/utils/comparisonRows';
import { quoteIdent } from '../../shared/utils/sqlUtils';
import { inspectTable } from '../ipc/schemaPlan';
import { decodeSqliteText, sqliteProjection } from '../io/sqliteComparison';
import { isRecord, requireValid } from '../tools/localToolPackage';
import type { SnapshotSources } from './snapshotSources';

type Scope=ReturnType<SnapshotSources['liveTable']>;
const invalid='工具需要返回 queryData 单表查询。请核对已授权列和行数上限。';
const failed='未能核实表结构、读取范围或结果，请刷新表格后重试。';
const oversized='工具查询结果超过 64 KiB，请减少列数或行数。';
const unsupported='查询包含复杂值、无效文本或不安全的数字，请调整所选列。';

// The guest supplies a tiny alias-only SELECT. Never execute a fragment of
// guest text. Parse the complete statement and rebuild it from host metadata.
export function planToolQuery(scope:Scope,result:ScriptResult,maximum:number) {
  requireValid(result.type==='json' && isRecord(result.value) && Object.keys(result.value).length===1 &&
    typeof result.value.queryData==='string' && result.value.queryData.length<=1024,invalid);
  const raw=result.value.queryData;
  requireValid(/^[a-zA-Z0-9_, \r\n\t]+$/.test(raw),invalid);
  const sql=raw.trim().toLowerCase().replace(/[ \r\n\t]+/g,' ');
  const match=/^select (c[1-9]\d?(?: *, *c[1-9]\d?)*) from current_table(?: where (c[1-9]\d?) is (not )?null)?(?: order by (c[1-9]\d?) (asc|desc))? limit ([1-9]\d{0,2})$/.exec(sql);
  requireValid(match,invalid);
  const aliases=match[1].split(',').map(s=>s.trim()),limit=Number(match[6]);
  const {engine,selected,table}=scope;
  const field=(alias:string)=>selected[Number(alias.slice(1))-1];
  requireValid(limit<=maximum && new Set(aliases).size===aliases.length && aliases.every(a=>!!field(a)) &&
    (!match[2] || aliases.includes(match[2])) && (!match[4] || aliases.includes(match[4])),invalid);
  const fields=aliases.map(field);
  const q=(name:string)=>quoteIdent(name,engine);
  const projection=engine==='sqlite'?sqliteProjection(fields):fields.map(q).join(', ');
  let statement='SELECT '+projection+' FROM '+comparisonTable(table,engine);
  if (match[2]) statement+=' WHERE '+q(field(match[2]))+' IS '+(match[3]?'NOT ':'')+'NULL';
  if (match[4]) statement+=' ORDER BY '+(engine==='sqlite'?q(table.table)+'.':'')+
    q(field(match[4]))+(match[5]==='desc'?' DESC':' ASC');
  statement+=' LIMIT '+limit;
  assertReadOnlySql(statement,engine);
  return {statement,fields,aliases,limit};
}

function scalar(input:unknown) {
  if (input===null || typeof input==='boolean') return input;
  if (typeof input==='bigint') return String(input);
  if (input instanceof Date && Number.isFinite(input.getTime())) return input.toISOString();
  if (typeof input==='number' && Number.isFinite(input) && (!Number.isInteger(input) || Number.isSafeInteger(input))) return input;
  if (typeof input==='string' && input.length<=snapshotLimits.bytes && !/[\0\ufffd\ud800-\udfff]/u.test(input)) return input;
  throw Error(unsupported);
}

export async function executeToolQuery(scope:Scope,query:ReturnType<typeof planToolQuery>,
    signal:AbortSignal,validate:()=>void,expectedStamp?:string) {
  const {table,adapter,names,engine}=scope;
  const {database,schema}=table;
  const {statement,fields,aliases,limit}=query;
  const active=()=>{signal.throwIfAborted(); validate();};
  const inspect=adapter.capabilities?.['sql.schema-session'];
  const stream=adapter.capabilities?.['sql.stream-rows'];
  requireValid(inspect && stream,failed);
  const stamp=async()=>{
    active();
    let id:string|undefined;
    await inspect({database,schema,table:table.table,write:false},async session=>{
      active();
      requireValid(!id,failed);
      const {identity,revision,structure}=await inspectTable(session,table);
      active();
      requireValid(structure.columns.length===names.length && structure.columns.every((c,i)=>c.name===names[i]),failed);
      id=identity+revision;
    },signal);
    active();
    requireValid(id,failed);
    return id;
  };
  let bytes=0,reason=failed;
  const rows:ReturnType<typeof scalar>[][]=[];
  try {
    const before=await stamp();
    requireValid(!expectedStamp || before===expectedStamp,failed);
    active();
    await stream({sql:statement,database,fields:[...fields],...(engine==='sqlite' && {requireCommitted:true as const})},
      async batch=>{
        active();
        requireValid(Array.isArray(batch) && batch.length<=128 && rows.length+batch.length<=limit,failed);
        for(const row of batch) {
          requireValid(row && Object.keys(row).length===fields.length && fields.every(k=>Object.hasOwn(row,k)),failed);
          reason=unsupported;
          if (engine==='sqlite') decodeSqliteText(row,fields);
          const values=fields.map(k=>scalar(row[k]));
          bytes+=Buffer.byteLength(JSON.stringify(values));
          reason=oversized;
          requireValid(bytes<=snapshotLimits.bytes,oversized);
          reason=failed;
          rows.push(values);
        }
        active();
      },signal);
    active();
    requireValid(before===await stamp(),failed);
    active();
    const text=JSON.stringify({kind:'queryData',phase:'result',columns:aliases,rows});
    reason=oversized;
    requireValid(Buffer.byteLength(text)<=snapshotLimits.bytes,oversized);
    return text;
  } catch {
    // Driver messages can contain paths, SQL or row values.
    active();
    throw Error(reason);
  }
}

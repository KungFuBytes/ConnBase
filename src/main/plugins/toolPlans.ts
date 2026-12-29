import type {EstimatedPlan,PlanRequest} from '../../../sdk/index';
import {needsRoutineReview} from '../../../sdk/readOnlySql';
import type {QueryExecutionResponse} from '../../shared/types/database';
import type {ScriptResult} from '../../shared/types/pluginScript';
import {buildExplainStatement} from '../../shared/utils/sqlFormatter';
import {splitSqlStatements} from '../../shared/utils/sqlUtils';
import type {ConnectionRegistry} from '../drivers/registry';
import {isRecord,requireValid} from '../tools/localToolPackage';

type Session=ReturnType<ConnectionRegistry['getSession']>;
type Driver=PlanRequest['driver'];
const limits={maxTimeoutMs:15000,maxPlanBytes:16384,maxRows:128,maxSqlBytes:8192};
const unsupported='此连接器不能核对预计执行计划的目标库';
const invalid='工具只可申请单条只读 SELECT 或 WITH 的预计执行计划，请检查语句、函数和超时时间';
const failed='无法获取预计执行计划，请检查所选库、语句和连接状态';
const timeout='获取预计执行计划超时，未向工具交付计划';

function statementFor(driver:Driver,result:ScriptResult) {
  requireValid(result.type==='json' && isRecord(result.value),invalid);
  const request=result.value;
  const {mode,sql,timeoutMs=limits.maxTimeoutMs}=request;
  requireValid(mode==='estimated' && typeof sql==='string' &&
    Object.keys(request).every(key=>['mode','sql','timeoutMs'].includes(key)) &&
    typeof timeoutMs==='number' && Number.isSafeInteger(timeoutMs) && timeoutMs>0 &&
    Buffer.byteLength(sql)<=limits.maxSqlBytes,invalid);
  // The native review and the driver must see exactly the same single statement.
  // Exclude comments, ambiguous quoting, session variables and direction controls.
  const body=sql.trim().replace(/;$/,'').trimEnd();
  requireValid(!/[;\\$@#\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Cf}\ud800-\udfff]|--|\/\*|\*\//u.test(body)
    && !needsRoutineReview(body,driver),invalid);
  let statement:string;
  try {statement=buildExplainStatement(body,driver);}
  catch {throw Error(invalid);}
  const parts=splitSqlStatements(statement);
  requireValid(parts.length===1 && parts[0]===statement,invalid);
  return {statement,ms:Math.min(timeoutMs,limits.maxTimeoutMs)};
}

const mysqlColumns=new Set(['id','select_type','table','partitions','type','possible_keys','key','key_len','ref','rows','filtered','Extra']);
function columnsMatch(driver:Driver,columns:string[]) {
  if(driver==='postgresql')return columns.length===1 && columns[0]==='QUERY PLAN';
  if(driver==='sqlite')return JSON.stringify(columns)===JSON.stringify(['id','parent','notused','detail']);
  return columns.length===new Set(columns).size && columns.every(c=>mysqlColumns.has(c)) &&
    ['id','select_type','table','type','rows','Extra'].every(c=>columns.includes(c));
}

function planResult(driver:Driver,statement:string,response:QueryExecutionResponse):EstimatedPlan {
  requireValid(response.hasError===false && response.results.length===1,failed);
  const page=response.results[0];
  requireValid(!page.cancelled && !page.error && page.sql===statement && !page.affectedRows &&
    page.rows.length>0 && page.rowCount===page.rows.length,failed);
  const columns=page.columns.map(c=>c.name);
  requireValid(columnsMatch(driver,columns),failed);
  const warnings:EstimatedPlan['warnings']=[];
  const rows:(string|number|boolean|null)[][]=[];
  const lines:string[]=[];
  let bytes=driver==='postgresql'?2:Buffer.byteLength(JSON.stringify({columns,rows:[]}));
  for(const record of page.rows){
    if(rows.length+lines.length===limits.maxRows){warnings.push('plan_rows_truncated');break;}
    requireValid(isRecord(record) && Object.keys(record).length===columns.length,failed);
    const row=columns.map(name=>{
      const value=record[name];
      requireValid(Object.hasOwn(record,name) && (value===null || typeof value==='string' || typeof value==='boolean' ||
        (typeof value==='number' && Number.isFinite(value) && Math.abs(value)<=Number.MAX_SAFE_INTEGER)),failed);
      return value;
    });
    if(driver==='postgresql'){
      const line=row[0];
      requireValid(typeof line==='string',failed);
      bytes+=Buffer.byteLength(JSON.stringify(line))-2+(lines.length?2:0);
      if(bytes<=limits.maxPlanBytes)lines.push(line);
    }else {
      bytes+=Buffer.byteLength(JSON.stringify(row))+(rows.length?1:0);
      if(bytes<=limits.maxPlanBytes)rows.push(row);
    }
    if(bytes>limits.maxPlanBytes){warnings.push('plan_truncated');break;}
  }
  requireValid(lines.length+rows.length>0,failed);
  const info={mode:'estimated' as const,truncated:warnings.length>0,warnings};
  return driver==='postgresql'?{...info,format:'text',rawPlan:lines.join('\n')}:
    {...info,format:'table',rawPlan:{columns,rows}};
}

// Reject late results even from drivers that do not implement physical cancellation.
async function bounded<T>(parent:AbortSignal,ms:number,check:()=>void,run:(signal:AbortSignal)=>Promise<T>) {
  check();
  const controller=new AbortController();
  const stop=()=>controller.abort();
  const expires=Date.now()+ms;
  const timer=setTimeout(stop,ms);
  parent.addEventListener('abort',stop,{once:true});
  try {
    const stopped=new Promise<never>((_,reject)=>controller.signal.addEventListener('abort',()=>reject(Error(timeout)),{once:true}));
    const value=await Promise.race([run(controller.signal),stopped]);
    check();
    requireValid(!controller.signal.aborted && Date.now()<expires,timeout);
    return value;
  } catch {
    check();
    throw Error(controller.signal.aborted || Date.now()>=expires?timeout:failed);
  } finally {
    clearTimeout(timer);
    parent.removeEventListener('abort',stop);
  }
}

export async function planScope(session:Session,database:string,signal:AbortSignal,check:()=>void) {
  const {adapter,config}=session;
  const driver=config.type;
  requireValid((driver==='postgresql'||driver==='mysql'||driver==='sqlite') && adapter.kind==='sql' &&
    typeof adapter.executeQuery==='function',unsupported);
  const catalog=adapter.capabilities?.['sql.catalog-search'];
  requireValid(catalog,unsupported);
  const verify=async(signal:AbortSignal,check:()=>void)=>{
    const listed=await bounded(signal,limits.maxTimeoutMs,check,s=>catalog({action:'databases'},s));
    requireValid(listed.kind==='names' && listed.names.filter(name=>name===database).length===1,unsupported);
  };
  await verify(signal,check);
  return {
    detail:'默认库 '+JSON.stringify(database)+' · 仅预计执行计划。每次运行先核对工具提出的 SQL。计划可能包含对象名、索引和过滤条件。',
    async read(signal:AbortSignal,check:()=>void,request:PlanRequest,
      propose:(text:string)=>Promise<ScriptResult>,approve:(detail:string)=>Promise<boolean>) {
      check();
      const proposal=await propose(JSON.stringify(request));
      check();
      const {statement,ms}=statementFor(driver,proposal);
      const detail=['默认库 '+JSON.stringify(database)+' · 最长 '+ms+' 毫秒',
        '请核对所有引用的库和对象。仅向工具交付估算信息，可能包含对象名、索引和过滤条件。','',statement].join('\n');
      requireValid(await approve(detail),'已取消本次预计执行计划');
      check();
      await verify(signal,check);
      check();
      return bounded(signal,ms,check,async s=>{
        const response=await adapter.executeQuery(statement,database,s);
        check();
        return planResult(driver,statement,response);
      });
    },
    request(role:string,text:string):PlanRequest {
      return {kind:'planRequest',driver,role,text,limits};
    },
  };
}

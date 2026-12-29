import type {SqlAdapter,SqlRoutine,SqlRoutineRequest,SqlRoutineResult} from '../../../sdk/adapter';
import {routineKey,routineLabel} from '../../shared/types/toolBindings';
import {isRecord,requireValid} from '../tools/localToolPackage';
import type {ConnectionRegistry} from '../drivers/registry';

const changed='无法唯一核对函数或存储过程，请刷新目录并核对例程签名。';
const label=(s:unknown,max=512)=>typeof s==='string' && s.length>0 && s.length<=max &&
  !!s.trim() && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(s);

function valid(item:SqlRoutine,database:string) {
  return isRecord(item) && item.database===database && label(database) && label(item.name) &&
    (item.type==='procedure'||item.type==='function') &&
    Object.keys(item).every(key=>['database','name','type'].includes(key) ||
      (key==='signature' && label(item.signature,2048)) ||
      ((key==='schema'||key==='packageName') && label(item[key])));
}

// The driver owns identifier interpretation. Reject a different scope, ambiguous matches,
// unexpected metadata and duplicates before displaying anything or crossing the sandbox.
export async function readRoutines(adapter:SqlAdapter,request:SqlRoutineRequest,signal:AbortSignal):Promise<SqlRoutineResult> {
  const lookup=adapter.capabilities?.['sql.routines'];
  requireValid(typeof lookup==='function',changed);
  const resolve=request.action==='resolveRoutine';
  const database=resolve?request.routine.database:request.database;
  const limit=resolve?1:request.limit;
  signal.throwIfAborted();
  const result=structuredClone(await lookup(structuredClone(request),signal));
  signal.throwIfAborted();
  requireValid(result?.kind==='routines' && typeof result.hasMore==='boolean' && Array.isArray(result.items) &&
    result.items.length<=limit && (!result.hasMore || result.items.length===limit),changed);
  const unique=new Set<string>();
  for(const item of result.items) {
    requireValid(valid(item,database),changed);
    const key=routineKey(item)!;
    requireValid(!unique.has(key),changed);
    unique.add(key);
  }
  if(resolve)requireValid(!result.hasMore && unique.has(routineKey(request.routine)!),changed);
  return {kind:'routines',items:result.items,hasMore:result.hasMore};
}

export async function routineInput(session:ReturnType<ConnectionRegistry['getSession']>,routine:SqlRoutine,
  signal:AbortSignal,check:()=>void) {
  const {adapter,config}=session;
  requireValid(adapter.kind==='sql' && valid(routine,routine.database) &&
    (!config.database||config.database===routine.database),changed);
  const read=async(parent:AbortSignal,current:()=>void)=>{
    current();
    const stop=AbortSignal.any([parent,AbortSignal.timeout(30000)]);
    let cancel!:()=>void;
    const interrupted=new Promise<never>((_,reject)=>{cancel=()=>reject(Error(changed));});
    stop.addEventListener('abort',cancel,{once:true});
    try {
      await Promise.race([readRoutines(adapter,{action:'resolveRoutine',routine},stop),interrupted]);
    } catch {throw Error(changed);}
    finally {stop.removeEventListener('abort',cancel);}
    current();
    return {routine:structuredClone(routine)};
  };
  await read(signal,check);
  return {detail:'仅提供所选例程标识，不提供定义，也不执行例程。\n'+routineLabel(routine)+'\n'+JSON.stringify(routine),read};
}

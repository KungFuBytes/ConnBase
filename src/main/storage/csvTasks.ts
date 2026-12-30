import { validate as validUuid } from 'uuid';
import type { TransferTable } from '../../shared/types/transfer';
import type { ImportMapping, ImportMatch, CsvTaskInfo } from '../../shared/types/workspace';
import type { StoredConnection } from './connectionVault';

// Never persist file names, filesystem grants, row values, selections or write tokens.
// Progress is reconstructed from the current database when the user reopens a task.
export interface StoredCsvTask {
  target:TransferTable;
  revision:string;
  updatedAt:string;
  binding:string;
  digests:string[];
  total:number;
  mapping:ImportMapping[];
  match:ImportMatch;
}

export function csvTargetKey(t:TransferTable) {
  return JSON.stringify([t.connectionId,t.database,t.schema,t.table]);
}
export function csvTaskInfo({revision,updatedAt,total,digests}:StoredCsvTask):CsvTaskInfo {
  return {revision,updatedAt,total,fileCount:digests.length};
}
const only=(obj:object,names:string[])=>!!obj && typeof obj==='object' && !Array.isArray(obj) &&
  Object.keys(obj).every(k=>names.includes(k));
const name=(v:unknown)=>typeof v==='string' && !!v.trim() && v.length<=512 && !/[\0\ud800-\udfff]/u.test(v);
const hash=(v:unknown)=>typeof v==='string' && /^[a-f0-9]{64}$/.test(v);
const dense=(values:unknown[],n:number)=>Array.isArray(values) && values.length<=n &&
  values.length>0 && Object.keys(values).length===values.length && Object.keys(values).every((k,i)=>k===String(i));
const conversions=['preserve','text','integer','empty-null','empty-default'];

export function validCsvTasks(values:StoredCsvTask[]|undefined,connections:StoredConnection[]) {
  if (values===undefined) return true;
  const seen=new Set<string>();
  if (!Array.isArray(values) || values.length>20 || Object.keys(values).length!==values.length) return false;
  return values.every(task=>{
    if (!only(task,['revision','updatedAt','target','binding','digests','total','mapping','match']) ||
        !validUuid(task.revision) || typeof task.updatedAt!=='string' || !Number.isFinite(Date.parse(task.updatedAt)) ||
        new Date(task.updatedAt).toISOString()!==task.updatedAt || !hash(task.binding) ||
        !dense(task.digests,32) || !task.digests.every(hash) || !Number.isSafeInteger(task.total) ||
        task.total<task.digests.length || task.total>100000 || Buffer.byteLength(JSON.stringify(task))>256*1024) return false;
    const {target:t,match,mapping}=task;
    if (!only(t,['database','connectionId','schema','table']) || !name(t.connectionId) || !name(t.database) ||
        !name(t.table) || (t.schema!==undefined && !name(t.schema)) ||
        !connections.some(c=>c.config.id===t.connectionId) || seen.has(csvTargetKey(t))) return false;
    seen.add(csvTargetKey(t));
    if (!only(match,['kind','index']) || (match.kind==='primary' ? Object.keys(match).length!==1 :
        match.kind!=='unique' || !name(match.index))) return false;
    if (!dense(mapping,256) || !mapping.every(field=>only(field,['source','target','conversion']) &&
        name(field.source) && (field.target===null || name(field.target)) && conversions.includes(field.conversion))) return false;
    const destinations=mapping.filter(m=>m.target!==null);
    return new Set(mapping.map(m=>m.source)).size===mapping.length && destinations.length>=2 &&
      new Set(destinations.map(m=>m.target)).size===destinations.length;
  });
}

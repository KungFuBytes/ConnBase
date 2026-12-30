import {randomUUID} from 'node:crypto';
import {validate as uuid} from 'uuid';
import {
  activityPointLimit,activityScopeLimit,type ActivityArchiveRequest,type ActivityArchiveView,
  type ActivityKind,type ActivityPoint,type SqlActivitySnapshot,
} from '../../shared/types/sqlActivity';
import type {StoredConnection} from './connectionVault';
import {pinRevision} from './objectPins';

export type ArchiveScope=Pick<ActivityArchiveRequest,'connectionId'|'database'>;
export type ArchiveCommand=Pick<ActivityArchiveRequest,'action'|'version'> | {action:'list'} |
  {action:'append';point:ActivityPoint};
export interface StoredActivityArchive extends ArchiveScope {
  revision:string;
  version:string;
  enabled:boolean;
  points:ActivityPoint[];
}
const kinds:ActivityKind[]=['queries','transactions','locks'];

// Cross the storage boundary with counts only. Discard session and blocker IDs,
// error details, notices and all other free text, including the session token.
export function activitySummary(snapshot:SqlActivitySnapshot):ActivityPoint {
  const {locks}=snapshot;
  const count=(k:ActivityKind)=>snapshot[k].error?null:snapshot[k].rows.length;
  const timed=locks.error?[]:locks.rows.flatMap(r=>r.seconds===null?[]:[r.seconds]);
  return {
    at:locks.sampledAt,queries:count('queries'),transactions:count('transactions'),locks:count('locks'),
    truncated:kinds.filter(k=>!snapshot[k].error&&snapshot[k].truncated),
    maxWait:timed.length?Math.max(...timed):null,
    lowerBound:!!timed.length&&(locks.truncated||timed.length!==locks.rows.length),
    limited:!!snapshot.notice,
  };
}
const shape=(item:object,keys:string[])=>!!item && typeof item==='object' && !Array.isArray(item) &&
  keys.length===Object.keys(item).length && keys.every(k=>Object.hasOwn(item,k));
const databaseName=(s:string)=>typeof s==='string' && !!s.length && s.length<=256 && !s.includes('\0');

function validPoint(point:ActivityPoint) {
  if(!shape(point,['at',...kinds,'truncated','maxWait','lowerBound','limited']))return false;
  const {at,locks,truncated,maxWait,lowerBound,limited}=point;
  return Number.isSafeInteger(at) && at>0 && at<=8640000000000000 &&
    typeof lowerBound==='boolean' && typeof limited==='boolean' &&
    kinds.every(k=>point[k]===null || (Number.isInteger(point[k]) && point[k]>=0 && point[k]<=100)) &&
    Array.isArray(truncated) && new Set(truncated).size===truncated.length &&
    truncated.every(k=>kinds.includes(k) && point[k]===100) &&
    (maxWait===null ? !lowerBound : Number.isSafeInteger(maxWait) && maxWait>=0 &&
      !!locks && (lowerBound || !truncated.includes('locks')));
}
export function validActivityArchives(entries:StoredActivityArchive[]|undefined,connections:StoredConnection[]) {
  if(entries===undefined)return true;
  const ids=new Set(connections.map(c=>c.config.id)),scopes=new Set<string>();
  return Array.isArray(entries) && entries.length<=activityScopeLimit && entries.every(entry=>{
    if(!shape(entry,['connectionId','database','revision','version','enabled','points']))return false;
    const {connectionId,database,version,enabled,revision,points}=entry;
    const key=JSON.stringify([connectionId,database]);
    if(scopes.has(key))return false;
    scopes.add(key);
    return ids.has(connectionId) && databaseName(database) && typeof version==='string' && uuid(version) &&
      typeof revision==='string' && /^[a-f0-9]{64}$/.test(revision) && typeof enabled==='boolean' &&
      Array.isArray(points) && points.length<=activityPointLimit && points.every(validPoint);
  });
}

export function updateActivityArchive(entries:StoredActivityArchive[],connections:StoredConnection[],scope:ArchiveScope,
    command:ArchiveCommand):{next?:StoredActivityArchive[];view:ActivityArchiveView} {
  const {connectionId,database}=scope;
  if(!databaseName(database))throw Error('数据库名称无效。');
  const current=entries.find(r=>r.connectionId===connectionId&&r.database===database);
  const revision=pinRevision(connections,connectionId);
  const view=(entry?:StoredActivityArchive):ActivityArchiveView=>{
    const stale=!!entry && entry.revision!==revision;
    return {stale,enabled:!!entry?.enabled&&!stale,version:entry?.version??null,count:entry?.points.length??0,
      points:entry&&!stale&&command.action!=='append'?structuredClone(entry.points):[]};
  };
  if(command.action==='list')return {view:view(current)};
  const other=entries.filter(r=>r!==current);
  if(command.action==='append') {
    if(!current?.enabled||current.revision!==revision)return {view:view(current)};
    if(!validPoint(command.point))throw Error('采样摘要格式无效。');
  } else {
    if(command.version!==(current?.version??null))throw Error('本机采样记录已变化，请重新打开。');
    if(command.action==='clear' && current)return {next:other,view:view()};
    if(current && current.revision!==revision)throw Error('连接配置已变化，无法继续写入原摘要。');
    if(!((command.action==='disable' && current?.enabled)||(command.action==='enable' && !current?.enabled)))
      throw Error('本机采样设置已变化，请重新打开。');
    if(other.length>=activityScopeLimit)throw Error('已保留 '+activityScopeLimit+' 组摘要，请先清除不再需要的一组。');
  }
  const points=current?.points??[];
  const entry={connectionId,database,revision,version:randomUUID(),enabled:command.action!=='disable',
    points:command.action==='append'?[structuredClone(command.point),...points.slice(0,activityPointLimit-1)]:points};
  return {next:[entry,...other],view:view(entry)};
}

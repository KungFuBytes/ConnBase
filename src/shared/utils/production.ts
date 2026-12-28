import type {ConnectionConfig} from '../types/connection';

type Scope=Pick<ConnectionConfig,'env'|'productionDatabases'>;
const normalize=(s:string)=>s.normalize('NFKC').toLowerCase();

export function validProductionList(value:unknown):value is string[] {
  return Array.isArray(value) && value.length>0 && value.length<=64 &&
    value.every(name=>typeof name==='string' && name.length>0 && name.length<=128 && name===name.trim() &&
      !/[\x00-\x1f\x7f*\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(name)) &&
    new Set(value.map(normalize)).size===value.length;
}

/** When no database can be proven, treat the entire connection as protected. */
export function isProduction(config?:Scope,database?:string):boolean {
  if (config?.env==='prod') return true;
  const protectedNames=config?.productionDatabases;
  if (!protectedNames?.length) return false;
  if (typeof database!=='string' || !database.trim()) return true;
  return protectedNames.some(name=>normalize(name)===normalize(database.trim()));
}

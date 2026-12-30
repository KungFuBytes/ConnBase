import type {ConnectionConfig} from '../types/connection';

type Scope=Pick<ConnectionConfig,'env'|'productionDatabases'> & Partial<Pick<ConnectionConfig,'type'|'filePath'|'database'>>;
const normalize=(s:string)=>s.normalize('NFKC').toLowerCase();

export function validProductionList(value:unknown):value is string[] {
  return Array.isArray(value) && value.length>0 && value.length<=64 &&
    value.every(name=>typeof name==='string' && name.length>0 && name.length<=128 && name===name.trim() &&
      !/[\x00-\x1f\x7f*\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(name)) &&
    new Set(value.map(normalize)).size===value.length;
}

// SQLite presents one main database as a file label, main, or an in-memory alias.
// A caller choosing another label must not bypass per-database confirmation.
export function reviewDatabase(config:Scope,requested:string):string {
  if (config.type!=='sqlite' || !config.productionDatabases?.length) return requested;
  const path=config.filePath || config.database || ':memory:';
  const aliases=path===':memory:'?['memory',':memory:']: [path.split(/[\\/]/).at(-1)!];
  for(const label of [requested,'main',...aliases]) {
    if(config.productionDatabases.some(n=>normalize(n)===normalize(label.trim()))) return label;
  }
  return requested;
}

/** When no database can be proven, treat the entire connection as protected. */
export function isProduction(config?:Scope,database?:string):boolean {
  if (!config) return false;
  if (config.env==='prod') return true;
  const protectedNames=config.productionDatabases;
  if (!protectedNames?.length) return false;
  // SQLite owns one main database. Live sessions intentionally omit file
  // paths, so aliases cannot safely narrow a protected connection.
  if (config.type==='sqlite' || typeof database!=='string' || !database.trim()) return true;
  const target=normalize(database.trim());
  return protectedNames.some(name=>normalize(name)===target);
}

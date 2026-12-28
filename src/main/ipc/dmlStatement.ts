import { renderParameters, type SqlParameter } from '../../shared/utils/sqlParameters';
import type { DmlPreviewRequest } from '../../shared/types/dmlPreview';

export type Dialect = 'mysql'|'postgresql'|'sqlite';
type Value = {literal:string; display:string|null};
const unsupported = '仅支持单表 UPDATE 或 DELETE，可使用标量常量、命名参数和 AND 连接的简单比较。请去掉注释、函数、子查询、排序、限制和其他语句。';
function reject(): never { throw Error(unsupported); }
const namePattern=/^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

export function parseDml(req:DmlPreviewRequest, dialect:Dialect) {
  const {sql, database, params}=req;
  if (typeof sql!=='string' || sql.length>16384 || !Array.isArray(params) || params.length>32) reject();
  if (typeof database!=='string' || !/^[A-Za-z0-9_\-]{1,128}$/.test(database) ||
      (dialect==='sqlite' && database!=='main')) throw Error('请指定当前数据库。');
  const variables = new Map<string,SqlParameter>();
  const used = new Set<string>();
  for (const p of params) {
    if (!p || typeof p.name!=='string' || !namePattern.test(p.name) || variables.has(p.name)) reject();
    variables.set(p.name,p);
  }
  // Sticky scanning: every character must participate in a recognized token.
  const token=/\s+|'(?:''|[^'\\\x00-\x1f])*'|["\x60][a-z_][a-z0-9_]*["\x60]|:?[a-z_][a-z0-9_]*|-?(?:0|[1-9]\d*)(?:\.\d+)?|!=|<>|<=|>=|[=<>.,;]/iy;
  const input:string[]=[];
  for (let i=0;i<sql.length;) {
    const next=token.exec(sql)?.[0];
    if (!next || input.length>256) reject();
    if (/^\s/.test(next) && /[^ \t\r\n]/.test(next)) reject();
    if (i && /[a-z0-9_]/i.test(sql[i-1]) && /^[a-z0-9_]/i.test(next)) reject();
    if (!/^\s/.test(next)) input.push(next);
    i=token.lastIndex;
  }
  let cursor=0;
  const pop=()=>input[cursor++] ?? '';
  const take=(word:string)=>{
    if (input[cursor]?.toUpperCase()!==word) return false;
    cursor++; return true;
  };
  const requireWord=(word:string)=>{if(!take(word))reject();};
  function identifier() {
    const raw=pop();
    const quote=dialect==='mysql'?'\x60':'"';
    if (raw[0]===quote && raw.at(-1)===quote && namePattern.test(raw.slice(1,-1))) return raw.slice(1,-1);
    if (!namePattern.test(raw)) reject();
    return dialect==='postgresql' ? raw.toLowerCase() : raw;
  }
  function value():Value {
    const raw=pop();
    if (raw.startsWith(':')) {
      const name=raw.slice(1);
      const p=variables.get(name);
      if (!p) reject();
      used.add(name);
      const literal=renderParameters(raw,dialect,[p]).trim();
      return {literal,display:p.type==='null' ? null : p.value};
    }
    if (raw.startsWith("'")) return {literal:raw,display:raw.slice(1,-1).replaceAll("''","'")};
    if (/^NULL$/i.test(raw)) return {literal:'NULL',display:null};
    if (/^(?:TRUE|FALSE)$/i.test(raw)) return {literal:raw.toUpperCase(),display:raw};
    if (raw.length<=128 && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw)) return {literal:raw,display:raw};
    return reject();
  }
  const kind=take('UPDATE') ? 'UPDATE' : take('DELETE') ? 'DELETE' : reject();
  if (kind==='DELETE') requireWord('FROM');
  let table=identifier();
  let schema:string|undefined;
  if (take('.')) {
    if (dialect==='postgresql') schema=table;
    else if (table!==database) throw Error('不支持跨库影响预览。');
    table=identifier();
  }
  if (dialect==='postgresql' && !schema) throw Error('请明确指定 PostgreSQL Schema，例如 public.items。');
  const assignments=new Map<string,Value>();
  if (kind==='UPDATE') {
    requireWord('SET');
    do {
      const name=identifier();
      if (assignments.size>=8 || assignments.has(name)) reject();
      requireWord('=');
      assignments.set(name,value());
    } while (take(','));
  }
  const conditions:Array<{name:string;operator:string;literal:string}>=[];
  if (take('WHERE')) {
    do {
      if (conditions.length>=12) reject();
      const name=identifier();
      if (take('IS')) {
        const operator=take('NOT')?'IS NOT':'IS';
        requireWord('NULL');
        conditions.push({name,operator,literal:'NULL'});
      } else {
        const operator=pop();
        if (!['=','!=','<>','<','<=','>','>='].includes(operator)) reject();
        const v=value();
        if (v.display===null) throw Error('判断 NULL 请使用 IS NULL 或 IS NOT NULL。');
        conditions.push({name,operator,literal:v.literal});
      }
    } while(take('AND'));
  }
  take(';');
  if (cursor!==input.length || used.size!==variables.size) reject();
  return {kind,table,schema,assignments,conditions} as const;
}

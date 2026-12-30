import { bindParameters, type ParameterType, type SqlParameter } from '../../shared/utils/sqlParameters';
import type { DmlPreviewRequest } from '../../shared/types/dmlPreview';
import type { DmlCalculation } from './dmlCalculation';

export type Dialect = 'mysql'|'postgresql'|'sqlite';
type Value = {literal:string; display:string|null; type:ParameterType};
const unsupported = '仅支持指定列名的单表 INSERT INTO … VALUES、UPDATE 或 DELETE。请使用常量或命名参数。更新还支持原列加、减、乘数值以及 ABS 和 COALESCE。不能安全推算其他函数、子查询和多条语句。';
function reject(): never { throw Error(unsupported); }
const namePattern=/^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

export function parseDml(req:DmlPreviewRequest, dialect:Dialect, purpose:'preview'|'scope') {
  const {sql, database, params}=req;
  if (typeof sql!=='string' || sql.length>16384 || /[\ud800-\udfff]/u.test(sql) ||
      !Array.isArray(params) || params.length>32) reject();
  if (typeof database!=='string' || !database.trim() ||
      (dialect!=='sqlite' && !/^[A-Za-z0-9_\-]{1,128}$/.test(database))) throw Error('请指定当前数据库。');
  const variables = new Map<string,SqlParameter>();
  const used = new Set<string>();
  for (const p of params) {
    if (!p || typeof p.name!=='string' || !namePattern.test(p.name) || variables.has(p.name) ||
        Object.keys(p).length!==3 || !['name','value','type'].every(k=>Object.hasOwn(p,k))) reject();
    variables.set(p.name,p);
  }
  // Sticky scanning: every character must participate in a recognized token.
  const token=/\s+|'(?:''|[^'\\\x00-\x1f])*'|["\x60][a-z_][a-z0-9_]*["\x60]|:?[a-z_][a-z0-9_]*|(?:0|[1-9]\d*)(?:\.\d+)?|!=|<>|<=|>=|[=<>.,;()+*-]/iy;
  const input:string[]=[];
  for (let i=0;i<sql.length;) {
    const next=token.exec(sql)?.[0];
    if (!next || input.length>5200 || (next==='-' && sql[i+1]==='-')) reject();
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
    const raw=take('-')?'-'+pop():pop();
    if (raw.startsWith(':')) {
      const name=raw.slice(1);
      const p=variables.get(name);
      if (!p) reject();
      used.add(name);
      return {literal:raw,display:p.type==='null' ? null : p.value,type:p.type};
    }
    if (raw.startsWith("'")) return {literal:raw,display:raw.slice(1,-1).replaceAll("''","'"),type:'text'};
    if (/^NULL$/i.test(raw)) return {literal:'NULL',display:null,type:'null'};
    if (/^(?:TRUE|FALSE)$/i.test(raw)) return {literal:raw.toUpperCase(),display:raw,type:'boolean'};
    if (raw.length<=128 && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw)) return {literal:raw,display:raw,type:'number'};
    return reject();
  }
  const kind=take('UPDATE') ? 'UPDATE' : take('DELETE') ? 'DELETE' : take('INSERT') ? 'INSERT' : reject();
  if (kind==='INSERT') requireWord('INTO');
  if (kind==='DELETE') requireWord('FROM');
  let table=identifier();
  let schema:string|undefined;
  if (take('.')) {
    if (dialect==='postgresql') schema=table;
    else if (table!==(dialect==='sqlite'?'main':database)) throw Error('不支持跨库影响预览。');
    table=identifier();
  }
  if (dialect==='postgresql' && !schema) throw Error('请明确指定 PostgreSQL Schema，例如 public.items。');
  function finish() {
    take(';');
    if (cursor!==input.length || used.size!==variables.size) reject();
    // Enforce the same placeholder grammar and byte budget as formal execution.
    // The compiled statement and values are never sent to the driver here.
    if (params.length) bindParameters(sql,dialect,params);
  }
  if (kind==='INSERT') {
    const names:string[]=[];
    requireWord('(');
    do {
      const name=identifier();
      if (names.length===24 || names.includes(name)) throw Error('请指定至多 24 个不重复的列名。');
      names.push(name);
    } while (take(','));
    requireWord(')');
    requireWord('VALUES');
    const rows:Value[][]=[];
    do {
      if (rows.length===100) throw Error('一次最多预览 100 行拟新增数据。');
      requireWord('(');
      const row=names.map((_,i)=>{
        if (i) requireWord(',');
        return value();
      });
      requireWord(')');
      rows.push(row);
    } while (take(','));
    finish();
    return {kind,table,schema,names,rows} as const;
  }
  function calculation(name:string):DmlCalculation {
    const fn=input[cursor+1]==='(';
    let op:DmlCalculation['op'];
    if(fn) {
      const routine=pop().toUpperCase();
      if(routine!=='ABS' && routine!=='COALESCE')reject();
      requireWord('(');
      if(identifier()!==name)reject();
      if(routine==='ABS'){requireWord(')');return {op:'ABS'}}
      requireWord(',');
      op='COALESCE';
    } else {
      if(identifier()!==name)reject();
      const arithmetic=pop();
      if(arithmetic!=='+' && arithmetic!=='-' && arithmetic!=='*')reject();
      op=arithmetic;
    }
    const operand=value();
    if(operand.type!=='number' || typeof operand.display!=='string')reject();
    if(fn)requireWord(')');
    return {op,value:operand.display,bound:operand.literal.startsWith(':')};
  }
  const assignments=new Map<string,Value|{calculation:DmlCalculation}>();
  if (kind==='UPDATE') {
    requireWord('SET');
    do {
      const name=identifier();
      if (assignments.size>=8 || assignments.has(name)) reject();
      requireWord('=');
      // Only the preview evaluator may interpret arithmetic. A wider preview grammar
      // must not turn an arbitrary production statement into an exempt write.
      const next=input[cursor]??'';
      if(purpose==='preview' && /^[a-z_"\x60]/i.test(next) && !/^(TRUE|FALSE|NULL)$/i.test(next)) {
        assignments.set(name,{calculation:calculation(name)});
      } else assignments.set(name,value());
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
  finish();
  return {kind,table,schema,assignments,conditions} as const;
}

import type { QueryExecutionResponse } from '../types/database';
import type { SqlDialect } from './sqlUtils';

export type ParameterType = 'text' | 'number' | 'boolean' | 'null';
export interface SqlParameter { name: string; type: ParameterType; value: string }
interface Placeholder { start: number; end: number; name: string }

const ambiguous = () => { throw Error('参数语句包含不明确的引号、转义、注释或占位符，请简化后重试。'); };
const tooMany = () => { throw Error('每次最多 64 个不同参数、1,024 次引用，语句和绑定值合计不超过 4 MiB。'); };
const dialects = new Set<SqlDialect>(['mysql', 'oceanbase', 'sqlite', 'postgresql', 'opengauss', 'kingbase', 'mssql']);

// Only scan when a candidate exists. Never interpret strings, quoted names, executable
// comments, PG casts, array slices or dialect-specific escapes as value placeholders.
function scan(sql: string, dialect: SqlDialect, strict=false) {
  const slots: Placeholder[] = [];
  const names = new Set<string>();
  if (!/:[a-z_]/i.test(sql)) return { slots, names };
  const mysql = dialect === 'mysql' || dialect === 'oceanbase';
  const pg = dialect === 'postgresql' || dialect === 'opengauss' || dialect === 'kingbase';
  let brackets = 0;
  for (let i = 0; i < sql.length;) {
    const ch = sql[i];
    if(strict && (ch==='?' || ch==='@' || ch==='\x00' || (ch==='$' && (!pg || /\d/.test(sql[i+1]??''))) ||
      (ch===':' && /\d/.test(sql[i+1]??'')) || (ch===';' && !/^[ \t\r\n]*$/.test(sql.slice(i+1))))) {
      throw Error('命名参数一次只执行一条语句，不能混用其他占位符。');
    }
    if (sql.startsWith('--', i) || (mysql && ch === '#')) {
      if (mysql && ch === '-' && !/\s/.test(sql[i+2] ?? ' ')) ambiguous();
      while (i < sql.length && sql[i] !== '\n' && sql[i] !== '\r') i++;
    } else if (sql.startsWith('/*', i)) {
      if (/^(?:[!+]|M!)/i.test(sql.slice(i+2, i+4))) ambiguous();
      let depth = 1;
      i += 2;
      while (i < sql.length && depth) {
        if (sql.startsWith('*/', i)) { depth--; i += 2; }
        else if (sql.startsWith('/*', i)) {
          if (!pg && dialect !== 'mssql') ambiguous();
          depth++; i += 2;
        } else i++;
      }
      if (depth) ambiguous();
    } else if (ch === "'" || ch === '"' || ch === '\x60' ||
              (ch === '[' && (dialect === 'sqlite' || dialect === 'mssql'))) {
      const close = ch === '[' ? ']' : ch;
      let closed = false;
      for (i++; i < sql.length; i++) {
        if (sql[i] === '\\') ambiguous();
        if (sql[i] !== close) continue;
        if (sql[i+1] === close) { i++; continue; }
        i++; closed = true; break;
      }
      if (!closed) ambiguous();
    } else if (ch === '$' && pg) {
      const tag = sql.slice(i).match(/^\$(?:[a-z_]\w*)?\$/i)?.[0];
      if (!tag) { i++; continue; }
      const end = sql.indexOf(tag, i+tag.length);
      if (end < 0) ambiguous();
      i = end+tag.length;
    } else if (ch === ':' && sql[i+1] === ':') {
      i += 2;
    } else if (ch === ':' && /[A-Za-z_]/.test(sql[i+1] ?? '')) {
      if (brackets || /[\w$\u0080-\uffff]/.test(sql[i-1] ?? '')) ambiguous();
      const start = i++;
      while (i < sql.length && /\w/.test(sql[i])) i++;
      if (i-start > 65 || /[$\u0080-\uffff]/.test(sql[i] ?? '')) ambiguous();
      const name = sql.slice(start+1, i);
      names.add(name);
      slots.push({ start, end:i, name });
      if (slots.length > 1024 || names.size > 64) tooMany();
    } else {
      if (pg && ch === '[') brackets++;
      if (pg && ch === ']') brackets--;
      i++;
    }
  }
  if (slots.length && !dialects.has(dialect)) throw Error('该 SQL 方言暂不支持命名参数。');
  return { slots, names };
}

export function sqlParameters(sql: string, dialect: SqlDialect) {
  return [...scan(sql, dialect).names];
}

export type BoundValue=string|number|boolean|null;

export function parameterValue({name,type,value}:SqlParameter):BoundValue {
  const error=Error('请检查参数 :'+name+' 的类型和值。长编号和高精度小数请用文本传递。');
  if(typeof value!=='string') throw error;
  switch(type) {
    case 'text':
      if(value.length>16384 || /[\0\ud800-\udfff]/u.test(value)) throw error;
      return value;
    case 'number': {
      if(value.length>128 || !/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) throw error;
      const n=Number(value);
      if(!Number.isFinite(n) || (Number.isInteger(n) && !Number.isSafeInteger(n))) throw error;
      // Reject decimal input silently shortened by the transport, including underflow.
      const canonical=value.includes('.') ? value.replace(/0+$/,'').replace(/\.$/,'') : value;
      const shortest=String(n).replace(/^(-?)(\d)(?:\.(\d+))?e-(\d+)$/,
        (_,sign,leading,rest,scale)=>sign+'0.'+'0'.repeat(Number(scale)-1)+leading+(rest??''));
      if(canonical!=='-0' && shortest!==canonical) throw error;
      return n;
    }
    case 'boolean':
      if(value!=='true' && value!=='false') throw error;
      return value==='true';
    case 'null':
      if(value!=='') throw error;
      return null;
    default: throw error;
  }
}

/** The template never contains user values. The driver receives one positional argument per occurrence. */
export function bindParameters(template:string,dialect:SqlDialect,params:SqlParameter[]) {
  if(typeof template!=='string' || template.length>4194304 || !Array.isArray(params) || params.length>64) tooMany();
  const {slots,names}=scan(template,dialect,true);
  const items=new Map<string,BoundValue>();
  if(!names.size || names.size!==params.length) throw Error('参数数量与模板不一致。');
  for(const param of params) {
    if(!param || typeof param!=='object' || Object.keys(param).length!==3 ||
      !['name','value','type'].every(k=>Object.hasOwn(param,k)) || !names.has(param.name) || items.has(param.name))
      throw Error('请按模板填写参数。');
    items.set(param.name,parameterValue(param));
  }
  const postgres=dialect==='postgresql'||dialect==='opengauss'||dialect==='kingbase';
  const values:BoundValue[]=[];
  const fragments:string[]=[];
  const encoder=new TextEncoder();
  let last=0;
  let bytes=1;
  for(const slot of slots) {
    const v=items.get(slot.name)!;
    const position=values.push(v);
    bytes+=1+encoder.encode(JSON.stringify(v)).length;
    if(bytes>4194304) tooMany();
    const placeholder=postgres?'$'+position:dialect==='mssql'?'@cb'+position:'?';
    fragments.push(template.slice(last,slot.start),' '+placeholder+' ');
    last=slot.end;
  }
  fragments.push(template.slice(last));
  const sql=fragments.join('');
  if(bytes+encoder.encode(sql).length>4194304) tooMany();
  return {sql,values};
}

/** Rows (including raw plans) can still contain values requested by the user. */
export function hideParameterDetails(response: QueryExecutionResponse, template: string): QueryExecutionResponse {
  return {
    ...response,
    results: response.results.map(r => ({
      ...r, sql:template, message:undefined,
      error: r.cancelled ? '已取消查询。' : r.error ? '参数化语句执行失败。数据库错误可能包含参数值，已隐藏详情。' : undefined,
    })),
  };
}

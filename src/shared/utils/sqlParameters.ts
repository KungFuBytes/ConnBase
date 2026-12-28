import type { QueryExecutionResponse } from '../types/database';
import type { SqlDialect } from './sqlUtils';

export type ParameterType = 'text' | 'number' | 'boolean' | 'null';
export interface SqlParameter { name: string; type: ParameterType; value: string }
interface Placeholder { start: number; end: number; name: string }

const ambiguous = () => { throw Error('参数语句包含不明确的引号、转义、注释或占位符，请简化后重试。'); };
const tooMany = () => { throw Error('每次最多 64 个不同参数、1,024 次引用，展开后不超过 4 MiB。'); };
const dialects = new Set<SqlDialect>(['mysql', 'oceanbase', 'sqlite', 'postgresql', 'opengauss', 'kingbase', 'mssql']);

// Only scan when a candidate exists. Never interpret strings, quoted names, executable
// comments, PG casts, array slices or dialect-specific escapes as value placeholders.
function scan(sql: string, dialect: SqlDialect) {
  const slots: Placeholder[] = [];
  const names = new Set<string>();
  if (!/:[a-z_]/i.test(sql)) return { slots, names };
  const mysql = dialect === 'mysql' || dialect === 'oceanbase';
  const pg = dialect === 'postgresql' || dialect === 'opengauss' || dialect === 'kingbase';
  let brackets = 0;
  for (let i = 0; i < sql.length;) {
    const ch = sql[i];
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

function literal({name, type, value}: SqlParameter, dialect: SqlDialect) {
  const error = Error('请检查参数 :' + name + ' 的数据类型和值。');
  if (typeof value !== 'string') throw error;
  switch (type) {
    case 'text': {
      if (value.length > 16384 || /[\0\ud800-\udfff]/u.test(value)) throw error;
      // The connector contract accepts SQL text only. A hex payload has no user-controlled
      // SQL syntax, irrespective of client escaping or NO_BACKSLASH_ESCAPES.
      if (dialect === 'mssql') {
        let utf16 = '';
        for (let i=0; i<value.length; i++) {
          const n = value.charCodeAt(i);
          utf16 += (n & 255).toString(16).padStart(2,'0') + (n >> 8).toString(16).padStart(2,'0');
        }
        return 'CONVERT(nvarchar(max), 0x' + utf16 + ')';
      }
      const hex = Array.from(new TextEncoder().encode(value), n=>n.toString(16).padStart(2,'0')).join('');
      if (dialect === 'sqlite') return "CAST(X'" + hex + "' AS TEXT)";
      if (dialect === 'mysql' || dialect === 'oceanbase') return "CONVERT(X'" + hex + "' USING utf8mb4)";
      return "pg_catalog.convert_from(pg_catalog.decode('" + hex + "', 'hex'), 'UTF8')";
    }
    case 'number':
      if (value.length > 128 || !/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) throw error;
      return value;
    case 'boolean':
      if (value !== 'true' && value !== 'false') throw error;
      return dialect === 'mssql' || dialect === 'sqlite' ? (value === 'true' ? '1' : '0') : value.toUpperCase();
    case 'null':
      if (value !== '') throw error;
      return 'NULL';
    default: throw error;
  }
}

export function renderParameters(sql: string, dialect: SqlDialect, params: SqlParameter[]) {
  const {slots, names} = scan(sql, dialect);
  const values = new Map<string,string>();
  if (names.size !== params.length) throw Error('参数数量与模板不一致。');
  for (const param of params) {
    if (!names.has(param.name) || values.has(param.name)) throw Error('请按模板填写参数。');
    values.set(param.name, literal(param, dialect));
  }
  const fragments: string[] = [];
  let last = 0;
  let length = sql.length;
  for (const slot of slots) {
    // Spaces prevent adjacent minus signs from forming a line comment.
    const replacement = ' ' + values.get(slot.name)! + ' ';
    if ((length += replacement.length) > 4*1024*1024) tooMany();
    fragments.push(sql.slice(last, slot.start), replacement);
    last = slot.end;
  }
  fragments.push(sql.slice(last));
  const expanded = fragments.join('');
  if (new TextEncoder().encode(expanded).length > 4*1024*1024) tooMany();
  return expanded;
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

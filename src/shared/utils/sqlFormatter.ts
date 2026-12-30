import { format, type SqlLanguage } from 'sql-formatter';
import { assertReadOnlySql } from '../../../sdk/readOnlySql';
import { splitSqlStatements, type SqlDialect } from './sqlUtils';
import { hasSql } from './sqlExecution';

const DIALECT_TO_FORMATTER: Record<SqlDialect, SqlLanguage> = {
  mysql: 'mysql',
  postgresql: 'postgresql',
  sqlite: 'sqlite',
  dameng: 'plsql',
  kingbase: 'postgresql',
  opengauss: 'postgresql',
  oceanbase: 'mysql',
  clickhouse: 'sql',
  mssql: 'tsql',
};

export function formatSqlPro(sqlText: string, dialect: SqlDialect): string {
  const trimmed = sqlText.trim();
  if (!trimmed) return sqlText;
  try {
    return format(trimmed, {
      language: DIALECT_TO_FORMATTER[dialect] || 'sql',
      paramTypes: /:[a-z_]/i.test(trimmed) ? { named: [':'] } : undefined,
      tabWidth: 2,
      keywordCase: 'upper',
      linesBetweenQueries: 2,
    });
  } catch {
    return format(trimmed, {
      language: 'sql',
      paramTypes: /:[a-z_]/i.test(trimmed) ? { named: [':'] } : undefined,
      tabWidth: 2,
      keywordCase: 'upper',
      linesBetweenQueries: 2,
    });
  }
}

export function minifySql(sqlText: string, dialect?: SqlDialect): string {
  const mysql = dialect === 'mysql' || dialect === 'oceanbase';
  let out = '', space = false;
  for (let i = 0; i < sqlText.length;) {
    const ch = sqlText[i];
    if (/\s/.test(ch)) { space = true; i++; continue; }
    if ((sqlText.startsWith('--', i) && (!mysql || /\s/.test(sqlText[i+2] ?? ' '))) || (mysql && ch === '#')) {
      while (i < sqlText.length && !/[\r\n]/.test(sqlText[i])) i++;
      space = true;
      continue;
    }
    const start = i;
    if (sqlText.startsWith('/*', i)) {
      const end = sqlText.indexOf('*/', i + 2);
      if (end < 0 || sqlText.slice(i + 2, end).includes('/*')) return sqlText;
      i = end + 2;
      if (!/^(?:[!+]|M!)/i.test(sqlText.slice(start + 2, start + 4))) { space = true; continue; }
    } else if (ch === "'" || ch === '"' || ch === '`' || (ch === '[' && dialect === 'mssql')) {
      const close = ch === '[' ? ']' : ch;
      let closed = false;
      for (i++; i < sqlText.length; i++) {
        if (sqlText[i] === '\\') return sqlText;
        if (sqlText[i] !== close) continue;
        if (sqlText[i + 1] === close) { i++; continue; }
        i++; closed = true; break;
      }
      if (!closed) return sqlText;
    } else {
      const tag = ch === '$' && sqlText.slice(i).match(/^\$(?:[A-Za-z_]\w*)?\$/)?.[0];
      if (tag) {
        const end = sqlText.indexOf(tag, i + tag.length);
        if (end < 0) return sqlText;
        i = end + tag.length;
      } else i++;
    }
    if (space && out) out += ' ';
    out += sqlText.slice(start, i);
    space = false;
  }
  return out;
}

export function buildExplainStatement(sqlText: string, dialect: SqlDialect): string {
  if (dialect === 'mssql') throw new Error('此驱动尚未提供独立的 SHOWPLAN 会话，已停止执行。');
  const statements = splitSqlStatements(sqlText).filter(hasSql);
  const cleaned = statements[0] ?? '';
  const message = '执行计划仅支持一条可确认只读的 SELECT 或 WITH 查询，请检查选区。';
  const body = cleaned.replace(/^(?:\s+|--[^\r\n]*|\/\*[\s\S]*?\*\/)+/, '');
  if (statements.length !== 1 || !/^(SELECT|WITH)\b/i.test(body)) throw new Error(message);
  try {
    assertReadOnlySql(sqlText, dialect);
    assertReadOnlySql(cleaned, dialect);
  } catch { throw new Error(message); }
  if (dialect === 'sqlite') return `EXPLAIN QUERY PLAN ${cleaned}`;
  if (dialect === 'postgresql') return `EXPLAIN VERBOSE ${cleaned}`;
  return `EXPLAIN ${cleaned}`;
}

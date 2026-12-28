import { format, type SqlLanguage } from 'sql-formatter';
import type { SqlDialect } from './sqlUtils';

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
      tabWidth: 2,
      keywordCase: 'upper',
      linesBetweenQueries: 2,
    });
  } catch {
    return format(trimmed, {
      language: 'sql',
      tabWidth: 2,
      keywordCase: 'upper',
      linesBetweenQueries: 2,
    });
  }
}

export function minifySql(sqlText: string): string {
  return sqlText
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function buildExplainStatement(sqlText: string, dialect: SqlDialect): string {
  const cleaned = sqlText.trim().replace(/;+\s*$/, '');
  if (!cleaned) return '';
  if (/^\s*EXPLAIN\b/i.test(cleaned)) return cleaned;
  if (dialect === 'sqlite') return `EXPLAIN QUERY PLAN ${cleaned}`;
  if (dialect === 'postgresql') return `EXPLAIN (ANALYZE false, VERBOSE true) ${cleaned}`;
  if (dialect === 'mssql') return `SET SHOWPLAN_TEXT ON;\n${cleaned};\nSET SHOWPLAN_TEXT OFF;`;
  return `EXPLAIN ${cleaned}`;
}

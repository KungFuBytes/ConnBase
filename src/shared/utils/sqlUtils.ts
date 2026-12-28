import type { DbType } from '../types/connection';
import { assertReadOnlySql } from '../../../sdk/readOnlySql';
import type { ColumnDraft, IndexDraft, RowMutation } from '../types/database';

export type SqlDialect =
  | 'mysql'
  | 'postgresql'
  | 'sqlite'
  | 'dameng'
  | 'kingbase'
  | 'opengauss'
  | 'oceanbase'
  | 'clickhouse'
  | 'mssql';

export function isSqlDb(type: DbType): type is SqlDialect {
  return (
    type === 'mysql' ||
    type === 'postgresql' ||
    type === 'sqlite' ||
    type === 'dameng' ||
    type === 'kingbase' ||
    type === 'opengauss' ||
    type === 'oceanbase' ||
    type === 'clickhouse' ||
    type === 'mssql'
  );
}

export function quoteIdent(name: string, dialect: SqlDialect): string {
  if (dialect === 'mysql' || dialect === 'oceanbase' || dialect === 'clickhouse') {
    return `\`${name.replace(/`/g, '``')}\``;
  }
  if (dialect === 'mssql') {
    return `[${name.replace(/\]/g, ']]')}]`;
  }
  return `"${name.replace(/"/g, '""')}"`;
}

export function qualifyTable(
  table: string,
  dialect: SqlDialect,
  database?: string,
  schema?: string
): string {
  if (dialect === 'postgresql' || dialect === 'kingbase' || dialect === 'opengauss') {
    const s = schema || 'public';
    return `${quoteIdent(s, dialect)}.${quoteIdent(table, dialect)}`;
  }
  if (dialect === 'mssql') {
    const s = schema || 'dbo';
    if (database) {
      return `${quoteIdent(database, dialect)}.${quoteIdent(s, dialect)}.${quoteIdent(table, dialect)}`;
    }
    return `${quoteIdent(s, dialect)}.${quoteIdent(table, dialect)}`;
  }
  if (dialect === 'dameng') {
    const s = schema || database;
    return s ? `${quoteIdent(s, dialect)}.${quoteIdent(table, dialect)}` : quoteIdent(table, dialect);
  }
  if ((dialect === 'mysql' || dialect === 'oceanbase' || dialect === 'clickhouse') && database) {
    return `${quoteIdent(database, dialect)}.${quoteIdent(table, dialect)}`;
  }
  return quoteIdent(table, dialect);
}

export function escapeSqlLiteral(value: unknown, dialect: SqlDialect): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'boolean') {
    if (dialect === 'sqlite' || dialect === 'mssql' || dialect === 'dameng') return value ? '1' : '0';
    return value ? 'TRUE' : 'FALSE';
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : 'NULL';
  }
  if (value instanceof Date) {
    return `'${value.toISOString().replace(/'/g, "''")}'`;
  }
  if (typeof value === 'object') {
    const json = JSON.stringify(value);
    return `'${json.replace(/'/g, "''")}'`;
  }
  const str = String(value);
  if (dialect === 'mysql' || dialect === 'oceanbase') {
    return `'${str.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  }
  return `'${str.replace(/'/g, "''")}'`;
}

/**
 * Splits a multi-statement SQL script into individual executable statements,
 * respecting single/double/backtick quotes, `--` line comments, `/* * /` block comments,
 * and PostgreSQL dollar-quoted blocks (`$$...$$` / `$tag$...$tag$`).
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inLineComment = false;
  let inBlockComment = false;
  let dollarTag: string | null = null;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1] ?? '';

    if (inLineComment) {
      current += ch;
      if (ch === '\n' || ch === '\r') inLineComment = false;
      continue;
    }

    if (inBlockComment) {
      current += ch;
      if (ch === '*' && next === '/') {
        current += '/';
        i++;
        inBlockComment = false;
      }
      continue;
    }

    if (dollarTag !== null) {
      if (sql.startsWith(dollarTag, i)) {
        current += dollarTag;
        i += dollarTag.length - 1;
        dollarTag = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (inSingle) {
      current += ch;
      if (ch === '\\' && next) {
        current += next;
        i++;
      } else if (ch === "'" && next === "'") {
        current += next;
        i++;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }

    if (inDouble) {
      current += ch;
      if (ch === '"' && next === '"') {
        current += next;
        i++;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }

    if (inBacktick) {
      current += ch;
      if (ch === '`' && next === '`') {
        current += next;
        i++;
      } else if (ch === '`') {
        inBacktick = false;
      }
      continue;
    }

    // Outside quotes/comments
    if (ch === '-' && next === '-') {
      inLineComment = true;
      current += '--';
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      current += '/*';
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      continue;
    }
    if (ch === '`') {
      inBacktick = true;
      current += ch;
      continue;
    }
    if (ch === '$') {
      const rest = sql.slice(i);
      const match = rest.match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (match) {
        dollarTag = match[0];
        current += dollarTag;
        i += dollarTag.length - 1;
        continue;
      }
    }

    if (ch === ';') {
      const trimmed = current.trim();
      if (trimmed.length > 0) {
        statements.push(trimmed);
      }
      current = '';
      continue;
    }

    current += ch;
  }

  const remainder = current.trim();
  if (remainder.length > 0) {
    statements.push(remainder);
  }
  return statements;
}

export function buildWhereFromKeys(
  primaryKeys: Record<string, unknown>,
  dialect: SqlDialect
): string {
  const entries = Object.entries(primaryKeys);
  if (entries.length === 0) {
    throw new Error('Cannot build WHERE clause without primary key / row identifier columns.');
  }
  return entries
    .map(([col, val]) => {
      const qCol = quoteIdent(col, dialect);
      if (val === null || val === undefined) {
        return `${qCol} IS NULL`;
      }
      return `${qCol} = ${escapeSqlLiteral(val, dialect)}`;
    })
    .join(' AND ');
}

export function buildMutationSql(
  mutation: RowMutation,
  table: string,
  dialect: SqlDialect,
  database?: string,
  schema?: string
): string {
  const target = qualifyTable(table, dialect, database, schema);

  if (mutation.type === 'insert') {
    const entries = Object.entries(mutation.values).filter(([, v]) => v !== undefined);
    if (entries.length === 0) {
      return `INSERT INTO ${target} DEFAULT VALUES`;
    }
    const cols = entries.map(([k]) => quoteIdent(k, dialect)).join(', ');
    const vals = entries.map(([, v]) => escapeSqlLiteral(v, dialect)).join(', ');
    return `INSERT INTO ${target} (${cols}) VALUES (${vals})`;
  }

  const keys = buildWhereFromKeys(mutation.primaryKeys, dialect);
  const original = mutation.originalValues;
  if (!original || Array.isArray(original) || typeof original !== 'object' ||
      Object.keys(original).some(k => Object.hasOwn(mutation.primaryKeys, k) || original[k] === undefined) ||
      (mutation.type === 'update' && (Object.keys(original).length !== Object.keys(mutation.changes).length ||
        Object.keys(mutation.changes).some(k => !Object.hasOwn(original, k))))) {
    throw new Error('缺少有效的字段原值，请重新载入数据。');
  }
  const predicates = Object.entries(original).map(([name, value]) => {
    const col = quoteIdent(name, dialect);
    if (value === null) return `${col} IS NULL`;
    const sql = escapeSqlLiteral(value, dialect);
    if (typeof value === 'string' && (dialect === 'mysql' || dialect === 'oceanbase')) return `BINARY ${col} = BINARY ${sql}`;
    if (typeof value === 'string' && dialect === 'sqlite') return `${col} COLLATE BINARY = ${sql}`;
    return `${col} = ${sql}`;
  });
  const whereClause = [keys, ...predicates].join(' AND ');
  if (mutation.type === 'update') {
    const changeEntries = Object.entries(mutation.changes);
    if (changeEntries.length === 0) {
      throw new Error('Update mutation has no changed columns.');
    }
    const setClause = changeEntries
      .map(([col, val]) => `${quoteIdent(col, dialect)} = ${escapeSqlLiteral(val, dialect)}`)
      .join(', ');
    return `UPDATE ${target} SET ${setClause} WHERE ${whereClause}`;
  }

  return `DELETE FROM ${target} WHERE ${whereClause}`;
}

export function buildColumnDefinition(col: ColumnDraft, dialect: SqlDialect): string {
  const parts: string[] = [quoteIdent(col.name, dialect), col.type || 'TEXT'];

  if (col.primaryKey && col.autoIncrement) {
    if (dialect === 'sqlite') {
      parts[1] = 'INTEGER';
      parts.push('PRIMARY KEY AUTOINCREMENT');
    } else if (dialect === 'mysql' || dialect === 'oceanbase') {
      parts.push('NOT NULL AUTO_INCREMENT PRIMARY KEY');
    } else if (dialect === 'mssql') {
      parts.push('IDENTITY(1,1) NOT NULL PRIMARY KEY');
    } else if (dialect === 'dameng') {
      parts.push('IDENTITY(1,1) NOT NULL PRIMARY KEY');
    } else if (dialect === 'clickhouse') {
      parts.push('NOT NULL');
    } else {
      parts[1] = col.type.toUpperCase().includes('BIG') ? 'BIGSERIAL' : 'SERIAL';
      parts.push('PRIMARY KEY');
    }
  } else {
    if (!col.nullable) parts.push('NOT NULL');
    if (col.defaultValue !== null && col.defaultValue !== undefined && col.defaultValue !== '') {
      parts.push(`DEFAULT ${col.defaultValue}`);
    }
    if (col.primaryKey) {
      parts.push('PRIMARY KEY');
    }
  }

  if (col.comment && dialect === 'mysql') {
    parts.push(`COMMENT ${escapeSqlLiteral(col.comment, dialect)}`);
  }

  return parts.join(' ');
}

export function buildDDLStatements(params: {
  dialect: SqlDialect;
  database?: string;
  schema?: string;
  table: string;
  isNewTable?: boolean;
  columns: ColumnDraft[];
  indexes?: IndexDraft[];
}): string[] {
  const { dialect, database, schema, table, isNewTable, columns, indexes = [] } = params;
  const target = dialect==='sqlite' ? 'main.'+quoteIdent(table,dialect) : qualifyTable(table, dialect, database, schema);
  const stmts: string[] = [];

  if (isNewTable) {
    const activeCols = columns.filter((c) => c.status !== 'deleted' && c.name.trim().length > 0);
    const pkCols = activeCols.filter((c) => c.primaryKey);
    const multiPk = pkCols.length > 1;
    const colDefs = activeCols.map((c) =>
      buildColumnDefinition(multiPk ? { ...c, primaryKey: false } : c, dialect)
    );
    if (multiPk) {
      colDefs.push(
        `PRIMARY KEY (${pkCols.map((c) => quoteIdent(c.name, dialect)).join(', ')})`
      );
    }
    stmts.push(`CREATE TABLE ${target} (\n  ${colDefs.join(',\n  ')}\n)`);
  } else {
    for (const col of columns) {
      if (col.status === 'added' && col.name.trim()) {
        stmts.push(`ALTER TABLE ${target} ADD COLUMN ${buildColumnDefinition(col, dialect)}`);
      } else if (col.status === 'deleted' && (col.originalName || col.name)) {
        const dropName = quoteIdent(col.originalName || col.name, dialect);
        stmts.push(`ALTER TABLE ${target} DROP COLUMN ${dropName}`);
      } else if (col.status === 'modified') {
        const orig = col.originalName || col.name;
        if (dialect === 'sqlite' && orig === col.name) {
          throw Error('SQLite 修改已有列的类型或约束需要重建表。');
        }
        if (orig !== col.name) {
          stmts.push(
            `ALTER TABLE ${target} RENAME COLUMN ${quoteIdent(orig, dialect)} TO ${quoteIdent(col.name, dialect)}`
          );
        }
        if (dialect === 'mysql') {
          stmts.push(`ALTER TABLE ${target} MODIFY COLUMN ${buildColumnDefinition(col, dialect)}`);
        } else if (dialect === 'postgresql') {
          stmts.push(
            `ALTER TABLE ${target} ALTER COLUMN ${quoteIdent(col.name, dialect)} TYPE ${col.type}`
          );
          stmts.push(
            `ALTER TABLE ${target} ALTER COLUMN ${quoteIdent(col.name, dialect)} ${
              col.nullable ? 'DROP NOT NULL' : 'SET NOT NULL'
            }`
          );
          if (col.defaultValue !== null && col.defaultValue !== '') {
            stmts.push(
              `ALTER TABLE ${target} ALTER COLUMN ${quoteIdent(col.name, dialect)} SET DEFAULT ${col.defaultValue}`
            );
          } else {
            stmts.push(
              `ALTER TABLE ${target} ALTER COLUMN ${quoteIdent(col.name, dialect)} DROP DEFAULT`
            );
          }
        }
        // SQLite supports RENAME COLUMN and ADD/DROP COLUMN (3.35+); type alteration requires table rebuild which is noted in UI
      }
    }
  }

  const drops: string[] = [];
  for (const idx of indexes) {
    if (idx.status === 'added' && idx.name.trim() && idx.columns.length > 0) {
      const uniqueSql = idx.unique ? 'UNIQUE ' : '';
      const colsSql = idx.columns.map((c) => quoteIdent(c, dialect)).join(', ');
      stmts.push(
        `CREATE ${uniqueSql}INDEX ${dialect==='sqlite'?'main.':''}${quoteIdent(idx.name, dialect)} ON ${dialect==='sqlite'?quoteIdent(table,dialect):target} (${colsSql})`
      );
    } else if (idx.status === 'deleted' && idx.name.trim()) {
      if (dialect === 'mysql') {
        stmts.push(`DROP INDEX ${quoteIdent(idx.name, dialect)} ON ${target}`);
      } else {
        const index = dialect==='sqlite' ? 'main.'+quoteIdent(idx.name,dialect) :
          dialect==='postgresql' ? qualifyTable(idx.name,dialect,database,schema) : quoteIdent(idx.name,dialect);
        if (dialect === 'postgresql') drops.push(`DROP INDEX ${index}`);
        else stmts.push(`DROP INDEX IF EXISTS ${index}`);
      }
    }
  }

  return [...drops, ...stmts];
}

export function buildInsertSqlExport(
  rows: Record<string, unknown>[],
  table: string,
  dialect: SqlDialect,
  database?: string,
  schema?: string
): string {
  if (rows.length === 0) return `-- No rows exported from ${table}\n`;
  const target = qualifyTable(table, dialect, database, schema);
  const cols = Object.keys(rows[0]);
  const colList = cols.map((c) => quoteIdent(c, dialect)).join(', ');
  const lines = [
    `-- NexusDB Studio SQL Export`,
    `-- Table: ${target}`,
    `-- Rows: ${rows.length}`,
    `-- Generated: ${new Date().toISOString()}`,
    '',
  ];

  for (const row of rows) {
    const values = cols.map((c) => escapeSqlLiteral(row[c], dialect)).join(', ');
    lines.push(`INSERT INTO ${target} (${colList}) VALUES (${values});`);
  }

  return lines.join('\n') + '\n';
}

export function isDestructiveSql(sql: string, dialect?: SqlDialect): boolean {
  try {
    for (const statement of splitSqlStatements(sql)) assertReadOnlySql(statement, dialect);
    return false;
  } catch {
    // Prompt for anything we cannot establish is read-only, including executable comments.
    return true;
  }
}

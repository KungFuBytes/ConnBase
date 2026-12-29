import type { ColumnMeta, TableStructure } from '../types/database';
import type { TransferTable } from '../types/transfer';
import { escapeSqlLiteral, qualifyTable, quoteIdent, type SqlDialect } from './sqlUtils';

type Row = Record<string, unknown>;

export class ComparisonError extends Error {}

export const comparisonRange = 'session-visible-tables';

export function comparisonTable(t: TransferTable, type: SqlDialect) {
  return type === 'sqlite' ? 'main.' + quoteIdent(t.table, type) : qualifyTable(t.table, type, t.database, t.schema);
}

// SQLite's unqualified PRAGMA table_info can otherwise describe a temporary object.
export async function verifySqliteTable(name: string, read: (query: string) => Promise<Row[]>) {
  if (/[;\\\0\ufffd]|--|\/\*/.test(name)) throw new ComparisonError('表名包含不支持的字符。');
  const literal = escapeSqlLiteral(name, 'sqlite');
  // hex(TEXT) exposes the database encoding. UTF-16 bytes can also form valid
  // but entirely different UTF-8 strings, so rejecting malformed UTF-8 is insufficient.
  const rows = await read("SELECT COUNT(*) AS cb_main,(SELECT encoding FROM pragma_encoding()) AS cb_encoding " +
    "FROM main.sqlite_master WHERE type='table' AND name=" +
    literal + " AND NOT EXISTS (SELECT 1 FROM temp.sqlite_master WHERE type IN ('table','view') AND name=" +
    literal + ' COLLATE NOCASE)');
  if (rows.length !== 1 || rows[0].cb_main !== 1) {
    throw new ComparisonError('无法确认 SQLite 主库表，或当前会话存在同名临时表或视图。请先核对 main 和 temp。');
  }
  if (rows[0].cb_encoding!=='UTF-8') throw new ComparisonError('仅支持 UTF-8 编码的 SQLite 数据库，请先核对主库编码。');
}

export const definition = (columns: ColumnMeta[]) => columns.map(c => [c.name, c.type, c.primaryKey]);
const normalizedType = (column: ColumnMeta) => column.type.trim().toLowerCase();

export function inspect(target: TransferTable, structure: TableStructure) {
  if (structure.database !== target.database || structure.table !== target.table ||
      (structure.schema !== undefined && structure.schema !== target.schema)) {
    throw new ComparisonError('返回的表结构与所选表不一致。');
  }
  const { columns } = structure;
  const unique = new Set(columns.map(c => c.name));
  if (!columns.length || unique.size !== columns.length ||
      columns.some(c => !c.name || /[\0\ufffd]/.test(c.name) || !c.type || typeof c.primaryKey !== 'boolean')) {
    throw new ComparisonError('列名重复或元数据不完整，无法对比。');
  }
  return columns;
}

export function projection(left: ColumnMeta[], right: ColumnMeta[]) {
  const leftKeys = left.filter(c => c.primaryKey);
  const rightKeys = right.filter(c => c.primaryKey);
  const byName = new Map(right.map(c => [c.name, c]));
  const common = (c: ColumnMeta) => {
    const other = byName.get(c.name);
    return other && c.primaryKey === other.primaryKey && normalizedType(c) === normalizedType(other);
  };
  if (!leftKeys.length || leftKeys.length !== rightKeys.length || !leftKeys.every(common)) {
    throw new ComparisonError('两表必须具有名称和类型相同的完整主键。');
  }
  const keys = leftKeys.map(c => c.name);
  const fields = left.filter(c => !c.primaryKey && common(c)).map(c => c.name);
  const selected = new Set([...keys, ...fields]);
  const excluded = [...new Set([...left, ...right].map(c => c.name).filter(name => !selected.has(name)))];
  if (!fields.length && excluded.length) throw new ComparisonError('除主键外没有名称和类型相同的列。');
  return { keys, fields, excluded };
}

export function canonical(value: unknown): unknown {
  if (typeof value === 'string' && /[\0\ufffd]/.test(value)) {
    throw new ComparisonError('文本含 NUL 或替换字符 U+FFFD，无法核对原值，已停止对比。');
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value) &&
      (!Number.isInteger(value) || Number.isSafeInteger(value))) return value;
  if (value instanceof Date) return ['date', value.toISOString()];
  if (value instanceof Uint8Array) return ['binary', ...value];
  if (Array.isArray(value)) return ['array', value.map(canonical)];
  if (typeof value === 'object' && (Object.getPrototypeOf(value) === null || Object.getPrototypeOf(value) === Object.prototype)) {
    return ['object', Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([name, item]) => [name, canonical(item)])];
  }
  throw new ComparisonError('存在缺失、超出安全精度或无法比较的值，已停止对比。');
}

export function rowId(row: Row, keys: string[]) {
  return JSON.stringify(keys.map(key => {
    const value = row[key];
    if (!Object.hasOwn(row, key) || !['string', 'number', 'boolean'].includes(typeof value) ||
        (typeof value === 'string' && !value.trim())) {
      throw new ComparisonError('发现空值或不可靠的主键，已停止对比。');
    }
    return canonical(value);
  }));
}

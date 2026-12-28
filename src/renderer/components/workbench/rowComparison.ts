import { assertReadOnlySql } from '../../../../sdk/readOnlySql';
import type { ColumnMeta, TableStructure } from '../../../shared/types/database';
import type { NexusApi } from '../../../shared/types/ipc';
import { qualifyTable, quoteIdent, type SqlDialect } from '../../../shared/utils/sqlUtils';

type Row = Record<string, unknown>;
type Reader = Pick<NexusApi['sql'], 'getTableStructure' | 'executeQuery' | 'cancelQuery'>;
export interface CompareTable {
  connectionId: string;
  connectionName: string;
  database: string;
  schema?: string;
  table: string;
  dialect: SqlDialect;
}

export const comparisonLabels = {
  left: '仅左方', right: '仅右方', changed: '值不同', same: '相同', uncertain: '待核实',
};
export type ComparisonStatus = keyof typeof comparisonLabels;
export interface ComparedRow {
  key: Row;
  status: ComparisonStatus;
  different: string[];
  left?: Row;
  right?: Row;
}
interface Side {
  target: CompareTable;
  total: number;
  read: number;
}
export interface RowComparison {
  left: Side;
  right: Side;
  keys: string[];
  fields: string[];
  excluded: string[];
  rows: ComparedRow[];
  complete: boolean;
}

export const compareLimit = 10000;
const pageSize = 250;
const maxBytes = 16 * 1024 * 1024;

export function sameTable(a: CompareTable, b: CompareTable) {
  return a.connectionId === b.connectionId && a.database === b.database &&
    a.schema === b.schema && a.table === b.table;
}

const definition = (columns: ColumnMeta[]) => columns.map(c => [c.name, c.type, c.primaryKey]);
const normalizedType = (column: ColumnMeta) => column.type.trim().toLowerCase();

function inspect(target: CompareTable, structure: TableStructure) {
  if (structure.database !== target.database || structure.table !== target.table ||
      (structure.schema !== undefined && structure.schema !== target.schema)) {
    throw new Error('返回的表结构与所选表不一致。');
  }
  const { columns } = structure;
  const unique = new Set(columns.map(c => c.name));
  if (!columns.length || unique.size !== columns.length ||
      columns.some(c => !c.name || !c.type || typeof c.primaryKey !== 'boolean')) {
    throw new Error('列名重复或元数据不完整，无法对比。');
  }
  return columns;
}

function projection(left: ColumnMeta[], right: ColumnMeta[]) {
  const leftKeys = left.filter(c => c.primaryKey);
  const rightKeys = right.filter(c => c.primaryKey);
  const byName = new Map(right.map(c => [c.name, c]));
  const common = (c: ColumnMeta) => {
    const other = byName.get(c.name);
    return other && c.primaryKey === other.primaryKey && normalizedType(c) === normalizedType(other);
  };
  if (!leftKeys.length || leftKeys.length !== rightKeys.length || !leftKeys.every(common)) {
    throw new Error('两表必须具有名称和类型相同的完整主键。');
  }
  const keys = leftKeys.map(c => c.name);
  const fields = left.filter(c => !c.primaryKey && common(c)).map(c => c.name);
  const selected = new Set([...keys, ...fields]);
  const excluded = [...new Set([...left, ...right].map(c => c.name).filter(name => !selected.has(name)))];
  if (!fields.length && excluded.length) throw new Error('除主键外没有名称和类型相同的列。');
  return { keys, fields, excluded };
}

function canonical(value: unknown): unknown {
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
  throw new Error('存在缺失、超出安全精度或无法比较的值，已停止对比。');
}

function rowId(row: Row, keys: string[]) {
  return JSON.stringify(keys.map(key => {
    const value = row[key];
    if (!Object.hasOwn(row, key) || !['string', 'number', 'boolean'].includes(typeof value) ||
        (typeof value === 'string' && !value.trim())) {
      throw new Error('发现空值或不可靠的主键，已停止对比。');
    }
    return canonical(value);
  }));
}

interface ReadOptions {
  sql: Reader;
  left: CompareTable;
  right: CompareTable;
  limit: number;
  signal: AbortSignal;
  checkSession: () => boolean;
  progress: (text: string) => void;
}

export async function compareTableRows(options: ReadOptions): Promise<RowComparison> {
  const { sql, left, right, limit, signal, checkSession, progress } = options;
  if (left.dialect !== right.dialect || sameTable(left, right)) throw new Error('请选择同一引擎中的另一张表。');
  if (left.dialect === 'clickhouse') throw new Error('此引擎的主键不保证唯一，无法可靠地对齐行。');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > compareLimit) throw new Error('每侧读取上限无效。');

  function check() {
    if (signal.aborted) throw new Error('已停止对比。');
    if (!checkSession()) throw new Error('连接已更换或断开，请重新选择后对比。');
  }
  async function structure(t: CompareTable) {
    check();
    const result = await sql.getTableStructure(t.connectionId, t.database, t.table, t.schema);
    check();
    return inspect(t, result);
  }
  async function read(t: CompareTable, query: string) {
    check();
    if (/[;\\\0]|--|\/\*/.test(query)) throw new Error('对象名包含不支持的字符，无法安全读取。');
    assertReadOnlySql(query, t.dialect);
    const id = crypto.randomUUID();
    const stop = () => { void sql.cancelQuery(id).catch(() => {}); };
    signal.addEventListener('abort', stop, { once: true });
    try {
      const result = await sql.executeQuery(t.connectionId, query, t.database, id);
      check();
      const [set] = result.results;
      if (result.hasError || result.results.length !== 1 || set.error || set.cancelled || set.rowCount !== set.rows.length) {
        throw new Error(set?.error || '未能完整读取对比数据。');
      }
      return set.rows;
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }
  const qualified = (t: CompareTable) => qualifyTable(t.table, t.dialect, t.database, t.schema);
  async function count(t: CompareTable) {
    const fn = t.dialect === 'mssql' ? 'COUNT_BIG' : 'COUNT';
    const rows = await read(t, `SELECT ${fn}(*) AS cb_count FROM ${qualified(t)}`);
    const value = rows.length === 1 && Object.values(rows[0]).length === 1 ? Object.values(rows[0])[0] : null;
    if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value))) throw new Error('无法确认表的实际行数。');
    return Number(value);
  }

  progress('正在核对主键和列类型…');
  const a = await structure(left);
  const b = await structure(right);
  const { keys, fields, excluded } = projection(a, b);
  const names = [...keys, ...fields];
  const encoder = new TextEncoder();
  async function readSide(t: CompareTable, label: string) {
    const total = await count(t);
    const rows = new Map<string, Row>();
    const end = Math.min(limit, total);
    const quote = (name: string) => quoteIdent(name, t.dialect);
    const select = `SELECT ${names.map(quote).join(', ')} FROM ${qualified(t)} ORDER BY ${keys.map(quote).join(', ')}`;
    let bytes = 0;
    for (let offset = 0; offset < end; offset += pageSize) {
      progress(`正在读取${label} · ${offset} / ${end} 行`);
      const size = Math.min(pageSize, end - offset);
      const page = t.dialect === 'mssql'
        ? ` OFFSET ${offset} ROWS FETCH NEXT ${size} ROWS ONLY` : ` LIMIT ${size} OFFSET ${offset}`;
      const batch = await read(t, select + page);
      if (batch.length !== size) throw new Error(`${label}行数变化或分页结果不完整，请重新对比。`);
      for (const result of batch) {
        const id = rowId(result, keys);
        if (rows.has(id)) throw new Error(`${label}存在重复主键或分页期间数据变化，请重新对比。`);
        if (names.some(name => !Object.hasOwn(result, name))) throw new Error(`${label}返回的列不完整。`);
        // A driver may return extra fields. They must not enter search, display or export.
        const row = Object.fromEntries(names.map(name => [name, result[name]]));
        for (const field of fields) canonical(row[field]);
        bytes += encoder.encode(JSON.stringify(row)).length;
        if (bytes > maxBytes) throw new Error(`${label}数据超过 16 MiB，请降低每侧读取上限。`);
        rows.set(id, row);
      }
    }
    return { rows, info: { target: t, total, read: rows.size } };
  }

  const lhs = await readSide(left, '左方');
  const rhs = await readSide(right, '右方');
  progress('正在复核行数与表结构…');
  async function recheck(t: CompareTable, total: number, columns: ColumnMeta[]) {
    if (await count(t) !== total || JSON.stringify(definition(await structure(t))) !== JSON.stringify(definition(columns))) {
      throw new Error('读取期间行数或表结构已变化，请重新对比。');
    }
  }
  await recheck(left, lhs.info.total, a);
  await recheck(right, rhs.info.total, b);
  check();

  const rows: ComparedRow[] = [];
  const keyOf = (row: Row) => Object.fromEntries(keys.map(name => [name, row[name]]));
  const leftComplete = lhs.info.read === lhs.info.total;
  const rightComplete = rhs.info.read === rhs.info.total;
  for (const [id, l] of lhs.rows) {
    const r = rhs.rows.get(id);
    const different = r ? fields.filter(field => JSON.stringify(canonical(l[field])) !== JSON.stringify(canonical(r[field]))) : [];
    const status = !r ? rightComplete ? 'left' : 'uncertain' : different.length ? 'changed' : 'same';
    rows.push({ key: keyOf(l), status, different, left: l, right: r });
  }
  for (const [id, r] of rhs.rows) {
    if (!lhs.rows.has(id)) rows.push({ key: keyOf(r), status: leftComplete ? 'right' : 'uncertain', different: [], right: r });
  }
  return { left: lhs.info, right: rhs.info, keys, fields, excluded, rows, complete: leftComplete && rightComplete };
}

export const isDifference = (row: ComparedRow) => row.status !== 'same' && row.status !== 'uncertain';

export function comparisonExport(report: RowComparison, filtered: ComparedRow[]) {
  const { left, right, keys, fields, excluded, complete } = report;
  return filtered.filter(isDifference).map(({ key, status, different, left: l, right: r }) => ({
    scope: { left, right, keys, fields, excluded, complete, consistentSnapshot: false, range: 'committed-tables' },
    status, key, different, left: l ?? null, right: r ?? null,
  }));
}

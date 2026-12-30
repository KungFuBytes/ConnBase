import { assertReadOnlySql } from '../../../sdk/readOnlySql';
import type { SqlAdapter } from '../../../sdk/adapter';
import type { SqliteComparisonPage } from '../../shared/types/rowComparison';
import type { TransferTable } from '../../shared/types/transfer';
import { ComparisonError, comparisonTable, inspect, verifySqliteTable } from '../../shared/utils/comparisonRows';
import { quoteIdent } from '../../shared/utils/sqlUtils';
import type { ConnectionRegistry } from '../drivers/registry';
import type { IoJob } from './jobs';

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const quote = (name: string) => quoteIdent(name, 'sqlite');
const invalid = 'SQLite 对比请求无效，请重新选表。';

// sql.js may truncate embedded NULs or substitute U+FFFD when it reads TEXT.
// Transport only actual TEXT cells as hex. Numbers, NULL and BLOB retain their types.
export function sqliteProjection(names: string[]) {
  return names.map(name => {
    const field = quote(name);
    return "CASE WHEN typeof(" + field + ")='text' THEN hex(" + field + ') ELSE ' + field + ' END AS ' + field;
  }).join(', ');
}

export function decodeSqliteText(row: Record<string, unknown>, names: string[]) {
  for (const name of names) {
    const value = row[name];
    if (typeof value !== 'string') continue;
    try {
      if (value.length % 2 || /[^0-9A-F]/.test(value)) throw Error();
      const text = decoder.decode(Buffer.from(value, 'hex'));
      if (/[\0\ufffd]/.test(text)) throw Error();
      row[name] = text;
    } catch {
      throw new ComparisonError('SQLite 主键或文本含 NUL、U+FFFD 或无效 UTF-8，无法核对原值。');
    }
  }
}

export async function checkSqliteSource(adapter: SqlAdapter, source: TransferTable, signal: AbortSignal) {
  await verifySqliteTable(source.table, async sql => {
    assertReadOnlySql(sql, 'sqlite');
    const response = await adapter.executeQuery(sql, source.database, signal);
    const [set] = response.results;
    if (response.hasError || response.results.length !== 1 || set.error || set.cancelled || set.rowCount !== 1) {
      throw new ComparisonError('无法确认 SQLite 主库与临时表的范围。');
    }
    return set.rows;
  });
}

// Keep the fixed type/encoding expressions out of the generic user SQL execution channel.
export async function readSqlitePage(registry: ConnectionRegistry, req: SqliteComparisonPage, job: IoJob, guard: () => void) {
  const { source, keys, names, limit, offset } = req;
  if (!source || Object.keys(req).some(k => !['action','requestId','source','keys','names','offset','limit'].includes(k)) ||
      Object.keys(source).some(k => !['connectionId','database','table'].includes(k)) ||
      !Array.isArray(keys) || !Array.isArray(names) || !keys.length || !names.length ||
      [source.connectionId, source.database, source.table, ...keys, ...names].some(v => typeof v !== 'string' ||
        !v.trim() || /[;\\\0\ufffd]|--|\/\*/.test(v)) ||
      new Set(names).size !== names.length || new Set(keys).size !== keys.length ||
      !Number.isSafeInteger(limit) || !Number.isSafeInteger(offset) ||
      offset < 0 || limit < 1 || limit > 250 || offset + limit > 10000 ||
      registry.getSession(source.connectionId).config.type !== 'sqlite') throw new ComparisonError(invalid);
  const adapter = registry.getSqlAdapter(source.connectionId);
  const check = () => {
    guard();
    job.signal.throwIfAborted();
    if (registry.getSqlAdapter(source.connectionId) !== adapter) throw new ComparisonError(invalid);
  };
  check();
  await checkSqliteSource(adapter, source, job.signal);
  check();
  const columns = inspect(source, await adapter.getTableStructure(source.database, source.table));
  const primary = columns.filter(c => c.primaryKey);
  const available = new Set(columns.map(c => c.name));
  if (keys.length !== primary.length || primary.some(c => !keys.includes(c.name) || !names.includes(c.name)) ||
      names.some(n => !available.has(n))) throw new ComparisonError('表结构已变化，请重新对比。');
  check();
  const table = comparisonTable(source, 'sqlite');
  const order = keys.map(name => table + '.' + quote(name)).join(', ');
  const sql = 'SELECT ' + sqliteProjection(names) + ' FROM ' + table + ' ORDER BY ' + order +
    ' LIMIT ' + limit + ' OFFSET ' + offset;
  assertReadOnlySql(sql, 'sqlite');
  const response = await adapter.executeQuery(sql, source.database, job.signal);
  check();
  const [set] = response.results;
  if (response.hasError || response.results.length !== 1 || set.error || set.cancelled ||
      set.rowCount !== limit || set.rows.length !== limit) throw new ComparisonError('SQLite 分页读取不完整。');
  let bytes = 0;
  for (const row of set.rows) {
    if (Object.keys(row).length !== names.length || names.some(key => !Object.hasOwn(row, key))) {
      throw new ComparisonError('SQLite 返回列不完整。');
    }
    decodeSqliteText(row, names);
    bytes += Buffer.byteLength(JSON.stringify(row));
    if (bytes > 16 * 1024 * 1024) throw new ComparisonError('数据超过 16 MiB，请降低每侧读取上限。');
  }
  return set.rows;
}

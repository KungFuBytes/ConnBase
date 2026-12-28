import type { ColumnMeta, RowMutation } from '../../shared/types/database';
import type {
  ImportDifference, ImportMapping, ImportPreview, ImportReview, ImportSelection, ImportTarget,
} from '../../shared/types/workspace';
import { checkMapping, checkUpdateFields, convertImportValue } from '../../shared/utils/importMapping';
import { buildWhereFromKeys, isSqlDb, qualifyTable, quoteIdent } from '../../shared/utils/sqlUtils';
import { assertReadOnlySql } from '../../../sdk/readOnlySql';
import type { ConnectionRegistry } from '../drivers/registry';
import { applyGridMutations } from '../ipc/tableGrid';

type Values = Record<string, unknown>;
type Update = Extract<RowMutation, { type: 'update' }>;
const keyOf = (values: Values, keys: string[]) => JSON.stringify(keys.map(key => String(values[key])));
const scalar = (v: unknown) => typeof v === 'boolean' || (typeof v === 'string' && !v.includes('\0')) ||
  (typeof v === 'number' && Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v)));
const blank = (v: unknown) => v == null || (typeof v === 'string' && !v.trim());

function sessionRestriction(req: ImportTarget, registry: ConnectionRegistry) {
  if (registry.getSession(req.connectionId).config.readOnly) return '只读连接仅可核对差异。';
  if (!registry.getSqlAdapter(req.connectionId).capabilities?.['sql.safe-mutations']) {
    return '该连接器不能在事务中校验原值和受影响行数，仅可核对差异。';
  }
}

// Never load the entire target table. Use full keys, quote values as strings
// (including numeric file cells for text keys) and match returned keys exactly.
async function lookup(req: ImportTarget, registry: ConnectionRegistry, keys: string[], fields: string[], wanted: Values[]) {
  const { dbType, database, tableOrCollection, schema, connectionId } = req;
  if (!isSqlDb(dbType) || !keys.length) throw new Error('仅支持按完整主键核对关系表。');
  const adapter = registry.getSqlAdapter(connectionId);
  const target = qualifyTable(tableOrCollection, dbType, database, schema);
  const projection = [...keys, ...fields].map(name => quoteIdent(name, dbType)).join(', ');
  const found = new Map<string, Values>();
  for (let i = 0; i < wanted.length; i += 100) {
    const batch = wanted.slice(i, i + 100);
    const predicates = batch.map(values => {
      const terms = Object.fromEntries(keys.map(k => [k, String(values[k])]));
      return '(' + buildWhereFromKeys(terms, dbType) + ')';
    });
    const sql = `SELECT ${projection} FROM ${target} WHERE ${predicates.join(' OR ')}`;
    assertReadOnlySql(sql, dbType);
    const result = await adapter.executeQuery(sql, database);
    if (adapter !== registry.getSqlAdapter(connectionId)) throw new Error('连接已变化，请重新核对。');
    const [set] = result.results;
    if (result.hasError || result.results.length !== 1 || set.cancelled || set.error || set.rows.length > batch.length) {
      throw new Error(set?.error || '未能按主键唯一读取目标记录，请重新核对。');
    }
    const expected = new Set(batch.map(key => keyOf(key, keys)));
    for (const row of set.rows) {
      const id = keyOf(row, keys);
      if (!expected.has(id)) continue; // database coercion or case-insensitive match
      if (found.has(id) || keys.some(k => !scalar(row[k]) || blank(row[k]))) {
        throw new Error('目标主键无法精确识别或不唯一，已停止核对。');
      }
      found.set(id, row);
    }
  }
  return found;
}

export async function compareImport(
  req: ImportTarget, registry: ConnectionRegistry, columns: ColumnMeta[], sample: ImportPreview['sample'],
  sources: string[], mapping: ImportMapping[],
): Promise<Omit<ImportReview, 'token'>> {
  if (sample.length > 10000) throw new Error('一次最多核对 10,000 条记录，请拆分文件。');
  checkMapping(mapping, sources, columns);
  const { keys, fields } = checkUpdateFields(mapping, columns);
  const rows: ImportDifference[] = [];
  const candidates = new Map<string, { row: ImportDifference; values: Values }>();
  const keyMappings = mapping.filter(m => m.target !== null && keys.includes(m.target));
  const fieldMappings = mapping.filter(m => m.target !== null && fields.includes(m.target));
  for (const { position, values } of sample) {
    const row: ImportDifference = { position, primaryKeys: {}, cells: [], status: 'missing' };
    rows.push(row);
    try {
      // Detect duplicate keys before converting non-key fields. A malformed
      // price on one line must not make a second line for the same key eligible.
      row.primaryKeys = Object.fromEntries(keyMappings.map(({ target, source, conversion }) => {
        const raw = Object.hasOwn(values, source) ? values[source] : undefined;
        return [target, blank(raw) ? undefined : convertImportValue(raw, conversion)];
      }));
      if (keys.some(k => blank(row.primaryKeys[k]))) continue;
      if (keys.some(k => !scalar(row.primaryKeys[k]))) throw new Error('主键值无法精确表示。');
      const id = keyOf(row.primaryKeys, keys);
      const other = candidates.get(id);
      if (other) {
        other.row.status = row.status = 'duplicate';
        continue;
      }
      row.status = 'unmatched';
      candidates.set(id, { row, values });
    } catch (error) {
      row.status = 'invalid';
      row.reason = error instanceof Error ? error.message : String(error);
    }
  }

  const wanted = rows.filter(row => row.status === 'unmatched').map(row => row.primaryKeys);
  const found = await lookup(req, registry, keys, fields, wanted);
  for (const [id, { row, values }] of candidates) {
    const current = found.get(id);
    if (!current || row.status === 'duplicate') continue;
    row.primaryKeys = Object.fromEntries(keys.map(k => [k, current[k]]));
    for (const { source, target: field, conversion } of fieldMappings) {
      if (field === null || !Object.hasOwn(values, source)) continue;
      const raw = values[source];
      if (blank(raw) && !(raw === '' && conversion === 'empty-null')) continue;
      const original = current[field];
      let proposed;
      try {
        proposed = convertImportValue(raw, conversion);
      } catch {
        row.status = 'invalid';
        row.reason = '字段「' + field + '」无法转换。';
        break;
      }
      if ((original !== null && !scalar(original)) || (proposed !== null && !scalar(proposed)) ||
          (proposed === null && !columns.find(c => c.name === field)?.nullable)) {
        row.status = 'invalid';
        row.reason = `字段「${field}」无法安全写入或比较。`;
        break;
      }
      if (original === proposed || (original !== null && proposed !== null && String(original) === String(proposed))) continue;
      row.cells.push({ field, original, proposed });
    }
    if (row.status !== 'invalid') row.status = row.cells.length ? 'changed' : 'unchanged';
  }
  return { rows, writeRestriction: sessionRestriction(req, registry) };
}

export async function verifyUpdates(
  req: ImportTarget, registry: ConnectionRegistry, review: ImportReview, selection: ImportSelection[],
) {
  if (!Array.isArray(selection) || !selection.length) throw new Error('请先勾选需要更新的字段。');
  const choices = new Map(review.rows.filter(row => row.status === 'changed').map(row => [row.position, row]));
  const mutations: Update[] = [];
  const fields = new Set<string>();
  const selected = selection.map(({ position, fields: names }) => {
    const row = choices.get(position);
    if (!row || !Array.isArray(names) || !names.length || new Set(names).size !== names.length) {
      throw new Error('选中行无效，请重新核对。');
    }
    choices.delete(position);
    const cells = row.cells.filter(cell => names.includes(cell.field));
    if (cells.length !== names.length) throw new Error('存在未审核的更新字段。');
    for (const cell of cells) fields.add(cell.field);
    mutations.push({
      type: 'update', primaryKeys: row.primaryKeys,
      changes: Object.fromEntries(cells.map(c => [c.field, c.proposed])),
      originalValues: Object.fromEntries(cells.map(c => [c.field, c.original])),
    });
    return row;
  });
  const keys = Object.keys(selected[0].primaryKeys);
  const found = await lookup(req, registry, keys, [...fields], selected.map(r => r.primaryKeys));
  const conflicts = new Set<number>();
  for (const [i, mutation] of mutations.entries()) {
    const current = found.get(keyOf(mutation.primaryKeys, keys));
    if (!current || Object.entries(mutation.originalValues).some(([k, v]) => current[k] !== v)) {
      conflicts.add(selected[i].position);
    }
  }
  const rows = review.rows.map(row => conflicts.has(row.position)
    ? { ...row, status: 'conflict' as const, reason: '记录已变化或删除' } : row);
  return { rows, mutations, conflicts: conflicts.size };
}

export async function updateExisting(req: ImportTarget, registry: ConnectionRegistry, mutations: Update[]) {
  const { connectionId, database, schema, tableOrCollection: table } = req;
  const result = await applyGridMutations(registry, { connectionId, database, schema, table, mutations });
  if (!result.success || result.affectedRows !== mutations.length) {
    throw new Error(result.error || '更新结果与预期不符，请核对目标表。');
  }
  return result.affectedRows;
}

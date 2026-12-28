import { createHash, randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import type { ColumnMeta } from '../../shared/types/database';
import type { ImportMapping, ImportMode, ImportPreview, ImportRequest, ImportResult, ImportReview, ImportTarget } from '../../shared/types/workspace';
import { checkMapping, mapImportRow } from '../../shared/utils/importMapping';
import { isSqlDb, splitSqlStatements } from '../../shared/utils/sqlUtils';
import type { ConnectionRegistry } from '../drivers/registry';
import { parseImportRows } from './importRecords';
import { maxWorkbookBytes, parseExcelRows } from './excelImport';
import { compareImport, updateExisting, verifyUpdates } from './importReview';

interface PreparedImport {
  digest: string;
  columns?: ColumnMeta[];
  rows: ImportPreview['sample'];
  mapping: ImportMapping[];
  script?: string;
}

// Only the main process holds the authorized path and original update values.
// A new preview or disconnect invalidates the previous review.
const pending = new WeakMap<object, {
  token: string; filePath: string; digest: string; mode: ImportMode; review?: ImportReview;
}>();

export function reviewForExport(registry: ConnectionRegistry, connectionId: string, token: string) {
  const state = pending.get(registry.getSession(connectionId));
  if (!state?.review || state.token !== token) throw new Error('差异报告已失效，请重新核对。');
  return { source: state.filePath, review: state.review };
}

async function readInput(filePath: string, excel: boolean) {
  const file = await open(filePath, 'r');
  try {
    const { size } = await file.stat();
    const limit = excel ? maxWorkbookBytes : 32 * 1024 * 1024;
    if (size > limit) throw new Error(excel ? 'Excel 文件不能超过 8 MiB。' : '文件超过 32 MiB，请拆分后再导入。');
    const bytes = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== size) throw new Error('读取期间文件大小发生变化，请重新预览。');
    return bytes.subarray(0, size);
  } finally {
    await file.close();
  }
}

function importSession(req: ImportTarget, registry: ConnectionRegistry, mode: ImportMode = 'append') {
  const session = registry.getSession(req.connectionId);
  if (mode !== 'update' && session.config.readOnly) throw new Error('连接已启用只读模式，无法导入文件。');
  if (session.config.type !== req.dbType) throw new Error('连接类型已变化，请重新选择。');
  if ((mode === 'update' && (!isSqlDb(req.dbType) || req.format === 'sql')) ||
      (req.format === 'xlsx' && mode !== 'update') ||
      !['csv', 'json', 'sql', 'xlsx'].includes(req.format) ||
      (!isSqlDb(req.dbType) && (req.dbType !== 'mongodb' || req.format === 'sql'))) {
    throw new Error('该连接不支持此导入格式。');
  }
  return session;
}

async function prepare(filePath: string, req: ImportTarget, registry: ConnectionRegistry): Promise<PreparedImport> {
  const { connectionId, database, schema, tableOrCollection, format, dbType } = req;
  const bytes = await readInput(filePath, format === 'xlsx');
  const text = format === 'xlsx' ? '' : new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const hash = createHash('sha256').update(JSON.stringify([connectionId, dbType, database, schema, tableOrCollection, format]))
    .update(bytes);
  if (format === 'sql') {
    if (!text.trim()) throw new Error('SQL 文件为空。');
    return { digest: hash.digest('hex'), rows: [], mapping: [], script: text };
  }
  const rows = format === 'xlsx' ? await parseExcelRows(bytes) : parseImportRows(text, format);
  const columns = isSqlDb(dbType)
    ? (await registry.getSqlAdapter(connectionId).getTableStructure(database, tableOrCollection, schema)).columns
    : undefined;
  if (columns) hash.update(JSON.stringify(columns));
  const sources = new Set<string>();
  for (const row of rows) for (const name of Object.keys(row.values)) sources.add(name);
  const mapping: ImportMapping[] = [...sources].map(source => ({
    source,
    target: !columns || columns.some(c => c.name === source) ? source : '',
    conversion: 'preserve',
  }));
  return { digest: hash.digest('hex'), rows, mapping, columns };
}

function mappedValues(data: PreparedImport, mapping: ImportMapping[]) {
  if (data.script !== undefined) {
    if (!Array.isArray(mapping) || mapping.length) throw new Error('SQL 文件不支持字段映射。');
    return [];
  }
  if (!data.rows.length) return [];
  checkMapping(mapping, data.mapping.map(field => field.source), data.columns);
  // Validate the whole file before issuing even the first insert.
  return data.rows.map(row => mapImportRow(row, mapping, data.columns));
}

async function writeDataset(req: ImportTarget, registry: ConnectionRegistry, data: PreparedImport, records: Record<string, unknown>[]) {
  const { connectionId, database, schema, tableOrCollection, dbType } = req;
  if (data.script !== undefined) {
    const result = await registry.getSqlAdapter(connectionId).executeQuery(data.script, database);
    if (result.hasError) {
      const reason = result.results.find(r => r.error)?.error || 'SQL 执行失败';
      throw new Error(`${reason}。已执行的语句可能已生效，请核对后再试。`);
    }
    return { importedCount: result.results.reduce((n, r) => n + (r.affectedRows ?? 0), 0) };
  }
  if (!records.length) return { importedCount: 0 };

  if (isSqlDb(dbType)) {
    const result = await registry.getSqlAdapter(connectionId).applyMutations({
      connectionId, database, schema, table: tableOrCollection,
      mutations: records.map(values => ({ type: 'insert', values })),
    });
    if (!result.success) throw new Error(result.error || '导入失败，请核对目标表。');
    if (result.affectedRows !== records.length) {
      throw new Error(`共 ${records.length} 条，数据库报告已影响 ${result.affectedRows} 行，请核对后再试。`);
    }
    return { importedCount: result.affectedRows };
  }

  const mongo = registry.getMongoAdapter(connectionId);
  let inserted = 0;
  try {
    for (const record of records) {
      const result = await mongo.insertDocument(database, tableOrCollection, JSON.stringify(record));
      if (!result.success) throw new Error(result.error || '文档写入失败');
      inserted++;
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`共 ${records.length} 条，已写入 ${inserted} 条，第 ${data.rows[inserted].position} 行写入失败，已停止。\n${reason}`);
  }
  return { importedCount: inserted };
}

/** Trusted local entry point. The desktop IPC uses handleImportRequest exclusively. */
export async function importDatasetFromFile(filePath: string, req: ImportTarget, registry: ConnectionRegistry) {
  const session = importSession(req, registry);
  const data = await prepare(filePath, req, registry);
  if (session !== importSession(req, registry)) throw new Error('连接已变化，请重新选择文件。');
  return writeDataset(req, registry, data, mappedValues(data, data.mapping));
}

export async function handleImportRequest(
  req: ImportRequest,
  registry: ConnectionRegistry,
  chooseFile: () => Promise<string | undefined>,
): Promise<ImportResult> {
  if ('filePath' in req || !['preview', 'apply', 'compare', 'recheck', 'update'].includes(req.action)) {
    throw new Error('请先选择文件并预览。');
  }
  const mode = req.action === 'preview' ? req.mode : req.action === 'apply' ? 'append' : 'update';
  if (mode !== 'append' && mode !== 'update') throw new Error('请选择追加或核对已有记录。');
  const session = importSession(req, registry, mode);
  if (req.action === 'preview') {
    const filePath = await chooseFile();
    if (!filePath) return { success: false, canceled: true };
    const data = await prepare(filePath, req, registry);
    if (session !== importSession(req, registry, mode)) throw new Error('连接已变化，请重新选择文件。');
    const token = randomUUID();
    pending.set(session, { token, filePath, digest: data.digest, mode });
    return {
      success: true, filePath,
      preview: {
        token, total: data.script ? splitSqlStatements(data.script).length : data.rows.length,
        sample: data.rows.slice(0, 5), mapping: data.mapping, columns: data.columns,
        script: data.script?.slice(0, 2000),
      },
    };
  }

  const preview = pending.get(session);
  if (!preview || preview.token !== req.token || preview.mode !== mode) throw new Error('预览已失效，请重新选择文件。');
  const data = await prepare(preview.filePath, req, registry);
  const assertFresh = () => {
    if (pending.get(session) !== preview || session !== importSession(req, registry, mode) || data.digest !== preview.digest) {
      throw new Error('文件、连接或目标结构已变化，请重新预览。');
    }
  };
  assertFresh();
  if (req.action === 'compare') {
    if (preview.review || !data.columns) throw new Error('请重新预览文件。');
    const diff = await compareImport(req, registry, data.columns, data.rows, data.mapping.map(m => m.source), req.mapping);
    assertFresh();
    const review = { ...diff, token: randomUUID() };
    pending.set(session, { ...preview, review, token: review.token });
    return { success: true, review };
  }
  if (req.action === 'update' || req.action === 'recheck') {
    if (!preview.review) throw new Error('请先核对差异。');
    const { conflicts, rows, mutations } = await verifyUpdates(req, registry, preview.review, req.selection);
    assertFresh();
    if (req.action === 'recheck' || conflicts) {
      const review = { ...preview.review, rows, token: randomUUID() };
      pending.set(session, { ...preview, review, token: review.token });
      return { success: true, review };
    }
    if (preview.review.writeRestriction) throw new Error(preview.review.writeRestriction);
    pending.delete(session);
    const importedCount = await updateExisting(req, registry, mutations);
    return { success: true, filePath: preview.filePath, importedCount };
  }
  if (req.action !== 'apply') throw new Error('不支持的导入操作。');
  let records;
  try {
    records = mappedValues(data, req.mapping);
  } catch (error) {
    // The user can still correct a conversion that failed outside the sample.
    return { success: false, canRemap: true, error: error instanceof Error ? error.message : String(error) };
  }
  pending.delete(session);
  const result = await writeDataset(req, registry, data, records);
  return { success: true, filePath: preview.filePath, ...result };
}

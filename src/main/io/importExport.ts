import fs from 'node:fs';
import Papa from 'papaparse';
import type { ExportFormat, ExportRequest, ImportFormat, ImportRequest } from '../../shared/types/workspace';
import {
  buildInsertSqlExport,
  isSqlDb,
  type SqlDialect,
} from '../../shared/utils/sqlUtils';
import type { ConnectionRegistry } from '../drivers/registry';

export function serializeExportContent(params: {
  rows: Record<string, unknown>[];
  format: ExportFormat;
  tableOrCollection: string;
  dialect: SqlDialect;
  database?: string;
  schema?: string;
}): string {
  const { rows, format, tableOrCollection, dialect, database, schema } = params;

  if (format === 'json') {
    return JSON.stringify(rows, null, 2) + '\n';
  }

  if (format === 'sql') {
    return buildInsertSqlExport(rows, tableOrCollection, dialect, database, schema);
  }

  // CSV with UTF-8 BOM for clean Excel compatibility
  const flatRows = rows.map((row) => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row)) {
      if (v !== null && typeof v === 'object') {
        out[k] = JSON.stringify(v);
      } else {
        out[k] = v;
      }
    }
    return out;
  });

  const csv = Papa.unparse(flatRows);
  return `\uFEFF${csv}\n`;
}

export function parseImportRecords(
  content: string,
  format: Exclude<ImportFormat, 'sql'>
): Record<string, unknown>[] {
  const cleaned = content.replace(/^\uFEFF/, '').trim();
  if (!cleaned) return [];

  if (format === 'json') {
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object');
    }
    if (parsed && typeof parsed === 'object') {
      return [parsed as Record<string, unknown>];
    }
    throw new Error('JSON file must contain an object or an array of objects.');
  }

  const parsedCsv = Papa.parse<Record<string, unknown>>(cleaned, {
    header: true,
    skipEmptyLines: true,
    dynamicTyping: true,
  });

  if (parsedCsv.errors.length > 0 && parsedCsv.data.length === 0) {
    throw new Error(`CSV parse error: ${parsedCsv.errors[0].message}`);
  }

  return parsedCsv.data;
}

export async function exportDatasetToFile(
  filePath: string,
  req: ExportRequest,
  registry: ConnectionRegistry
): Promise<{ rowCount: number }> {
  let rows = req.rows ?? [];

  if (req.exportWholeTable || rows.length === 0) {
    if (isSqlDb(req.dbType)) {
      const adapter = registry.getSqlAdapter(req.connectionId);
      rows = await adapter.getAllRows(req.database, req.tableOrCollection, req.schema);
    } else if (req.dbType === 'mongodb') {
      const adapter = registry.getMongoAdapter(req.connectionId);
      rows = await adapter.getAllDocuments(req.database, req.tableOrCollection);
    } else if (req.dbType === 'elasticsearch') {
      const adapter = registry.getEsAdapter(req.connectionId);
      rows = await adapter.getAllDocuments(req.tableOrCollection);
    }
  }

  const dialect: SqlDialect = isSqlDb(req.dbType) ? req.dbType : 'sqlite';
  const content = serializeExportContent({
    rows,
    format: req.format,
    tableOrCollection: req.tableOrCollection,
    dialect,
    database: req.database,
    schema: req.schema,
  });

  fs.writeFileSync(filePath, content, 'utf8');
  return { rowCount: rows.length };
}

export async function importDatasetFromFile(
  filePath: string,
  req: ImportRequest,
  registry: ConnectionRegistry
): Promise<{ importedCount: number }> {
  if (registry.getSession(req.connectionId).config.readOnly) throw new Error('连接已启用只读模式，无法导入文件。');
  const content = fs.readFileSync(filePath, 'utf8');

  if (req.format === 'sql') {
    if (!isSqlDb(req.dbType)) {
      throw new Error('SQL script import is only supported for SQL databases.');
    }
    const adapter = registry.getSqlAdapter(req.connectionId);
    const res = await adapter.executeQuery(content, req.database);
    if (res.hasError) {
      const firstErr = res.results.find((r) => r.error)?.error || 'SQL import failed';
      throw new Error(firstErr);
    }
    const count = res.results.reduce((acc, r) => acc + (r.affectedRows ?? 1), 0);
    return { importedCount: count };
  }

  const records = parseImportRecords(content, req.format);
  if (records.length === 0) {
    return { importedCount: 0 };
  }

  if (isSqlDb(req.dbType)) {
    const adapter = registry.getSqlAdapter(req.connectionId);
    const result = await adapter.applyMutations({
      connectionId: req.connectionId,
      database: req.database,
      schema: req.schema,
      table: req.tableOrCollection,
      mutations: records.map((rec) => ({
        type: 'insert',
        values: rec,
      })),
    });
    if (!result.success) {
      throw new Error(result.error || 'Failed to insert imported rows.');
    }
    return { importedCount: records.length };
  }

  if (req.dbType === 'mongodb') {
    const adapter = registry.getMongoAdapter(req.connectionId);
    let inserted = 0;
    for (const rec of records) {
      const copy = { ...rec };
      delete copy._id;
      const res = await adapter.insertDocument(
        req.database,
        req.tableOrCollection,
        JSON.stringify(copy)
      );
      if (!res.success) {
        throw new Error(res.error || 'MongoDB import failed');
      }
      inserted++;
    }
    return { importedCount: inserted };
  }

  throw new Error(`Import is not supported for database type "${req.dbType}".`);
}

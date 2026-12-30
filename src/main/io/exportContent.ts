import Papa from 'papaparse';
import type { ExportFormat } from '../../shared/types/workspace';
import { buildInsertSqlExport, type SqlDialect } from '../../shared/utils/sqlUtils';

export function serializeExportContent(params: {
  rows: Record<string, unknown>[];
  format: ExportFormat;
  tableOrCollection: string;
  dialect: SqlDialect;
  database?: string;
  schema?: string;
}): string {
  const { rows, format, tableOrCollection, dialect, database, schema } = params;
  if (format === 'json') return JSON.stringify(rows, null, 2) + '\n';
  if (format === 'sql') return buildInsertSqlExport(rows, tableOrCollection, dialect, database, schema);
  if (format !== 'csv') throw new Error('不支持的导出格式。');

  // Include fields introduced by later documents. The BOM keeps Excel in UTF-8.
  if (!rows.length) return '\uFEFF';
  const columns = new Set<string>();
  for (const row of rows) for (const field of Object.keys(row)) columns.add(field);
  const fields = [...columns];
  const data = rows.map(row => fields.map(field => {
    const value = Object.hasOwn(row, field) ? row[field] : undefined;
    return value !== null && typeof value === 'object' ? JSON.stringify(value) : value;
  }));
  return `\uFEFF${Papa.unparse({ fields, data })}\r\n`;
}

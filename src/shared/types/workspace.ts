import type { DbType } from './connection';
import type { BindingLaunch } from './toolBindings';
import type { ColumnMeta } from './database';

export type TabKind =
  | 'binlog'
  | 'sql-query'
  | 'sql-table'
  | 'sql-designer'
  | 'er-diagram'
  | 'mongo-collection'
  | 'redis-browser'
  | 'es-index'
  | 'ssh-terminal'
  | 'sftp-browser'
  | 'virtual-files'
  | 'ssh-sftp'
  | 'terminal';

/** Opaque grant for one user-picked SQL file, valid only in this unlocked window. */
export interface SqlScriptFile { id: string; name: string }

export interface WorkspaceTab {
  toolId?: string;
  binlog?: BinlogLocation;
  id: string;
  kind: TabKind;
  title: string;
  connectionId: string;
  dbType: DbType;
  database?: string;
  schema?: string;
  table?: string;
  collection?: string;
  esIndex?: string;
  redisDb?: number;
  sftpInitialPath?: string;
  providerId?: string;
  initialSql?: string;
  scriptFile?: SqlScriptFile;
  dirty?: boolean;
  transactionOpen?: boolean;
}

export type StandaloneFileTab = Omit<WorkspaceTab,'kind'|'connectionId'|'dbType'> & {
  kind:'standalone-files';
  toolId:string;
  revision:string;
  providerId:string;
  connectionId?:never;
  dbType?:never;
};

/** A standalone workbench has no implicit database or selected connection. */
export type ToolWorkspaceTab = Omit<WorkspaceTab,'kind'|'connectionId'|'dbType'> & {
  kind:'plugin';
  toolId:string;
  revision:string;
} & (
  | {viewId:string; initial?:BindingLaunch; connectionId?:string; dbType?:DbType}
  | {viewId:null; entry?:import('./pluginScript').PanelEntry; initial?:never; connectionId?:never; dbType?:never}
);

export interface BinlogLocation {
  file: string;
  position: number;
  toolId?: string;
  /** End is exclusive. A saved range is restored without running it automatically. */
  endPosition?: number;
  maxEvents?: number;
  focusPosition?: number;
}

export interface HistoryEntry {
  binlog?: BinlogLocation;
  temporaryWrite?: true;
  id: string;
  connectionId: string;
  connectionName: string;
  dbType: DbType;
  database?: string;
  statement: string;
  durationMs: number;
  status: 'success' | 'error' | 'cancelled';
  rowCount?: number;
  errorMessage?: string;
  executedAt: string;
}

export interface SavedSnippet {
  id: string;
  title: string;
  description?: string;
  dbType: DbType;
  connectionId?: string;
  database?: string;
  content: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export type ExportFormat = 'csv' | 'json' | 'sql';
export type ImportFormat = 'csv' | 'json' | 'sql' | 'xlsx';

interface DatasetTarget {
  connectionId: string;
  dbType: DbType;
  database: string;
  schema?: string;
  tableOrCollection: string;
}

export interface ExportFilter {
  whereClause: string;
  sortColumn?: string;
  sortDirection: 'ASC' | 'DESC';
  totalRows: number;
}

export type DatasetExportRequest = DatasetTarget & { format: ExportFormat } & (
  | { scope: 'page' | 'selected'; rows: Record<string, unknown>[] }
  | { scope: 'matching'; filter: ExportFilter }
  | { scope: 'table' }
);

export type ExportRequest = DatasetExportRequest | {
  scope: 'review';
  format: 'xlsx';
  connectionId: string;
  tableOrCollection: string;
  token: string;
  selection: ImportSelection[];
};

export interface ExportResult {
  success: boolean;
  canceled?: boolean;
  filePath?: string;
  rowCount?: number;
  error?: string;
}

export interface ImportTarget extends DatasetTarget {
  format: ImportFormat;
}

export interface ImportMapping {
  source: string;
  /** null skips the field explicitly. */
  target: string | null;
  conversion: 'preserve' | 'text' | 'integer' | 'empty-null' | 'empty-default';
}

export type ImportMode = 'append' | 'update';
export interface CsvTaskInfo { revision:string; updatedAt:string; total:number; fileCount:number }
export type CsvStreamRequest = ImportTarget & {format:'csv';requestId:string} & (
  | {action:'preview'}
  | {action:'apply';token:string;mapping:ImportMapping[]}
  | {action:'discard';token:string}
  | {action:'review-preview'}
  | {action:'review-task'}
  | {action:'save-review';token:string}
  | {action:'resume-review'|'forget-review';revision:string}
  | {action:'compare';token:string;mapping:ImportMapping[];match:ImportMatch}
  | {action:'page';token:string;page:number;filter:CsvReviewFilter}
  | {action:'export-review';token:string;filter:CsvReviewFilter;selection:ImportSelection[]}
  | {action:'update';token:string;selection:ImportSelection[]}
  | {action:'discard-review';token:string}
);
export interface ImportSelection {
  position: number;
  fields: string[];
}

export type ImportUniqueKey = {index:string; fields:string[]};
export type ImportMatch = {kind:'primary'} | {kind:'unique';index:string};
export interface ImportSheet {
  name: string;
  rows: number;
  headers: string[];
}
/** One explicit source column for a missing header in the first selected sheet's layout. */
export interface ExcelColumnLink {
  sheet: string;
  header: string;
  source: string;
}
export interface ImportWorkbook {
  token: string;
  sheets: ImportSheet[];
}
export interface ImportSource {
  sheet: string;
  row: number;
}
export type ImportRequest = ImportTarget & (
  | { action: 'preview'; mode: ImportMode }
  | { action: 'sheets'; format: 'xlsx'; token: string; sheets: string[]; columnLinks: ExcelColumnLink[] }
  | { action: 'apply'; token: string; mapping: ImportMapping[] }
  | { action: 'compare'; match: ImportMatch; token: string; mapping: ImportMapping[] }
  | { action: 'recheck' | 'update'; token: string; selection: ImportSelection[] }
);

export interface CsvSourceLocation { file: string; row: number }

export interface ImportDifference {
  /** Selection identity across the entire batch. Display source for workbooks. */
  position: number;
  source?: ImportSource;
  csvSource?: CsvSourceLocation;
  matchValues: Record<string, unknown>;
  status: 'changed' | 'unchanged' | 'unmatched' | 'duplicate' | 'missing' | 'conflict' | 'invalid';
  cells: { field: string; original: unknown; proposed: unknown }[];
  reason?: string;
}

export interface ImportReview {
  token: string;
  match: ImportMatch;
  rows: ImportDifference[];
  writeRestriction?: string;
}

export type CsvReviewFilter = 'all' | ImportDifference['status'];
export interface CsvReviewPage extends ImportReview {
  savedTask?: CsvTaskInfo;
  page: number;
  pageSize: number;
  filter: CsvReviewFilter;
  total: number;
  counts: Record<ImportDifference['status'], number>;
}

export interface ImportPreview {
  token: string;
  uniqueKeys?: ImportUniqueKey[];
  uniqueKeyError?: string;
  total: number;
  selectedSheets?: string[];
  columnLinks?: ExcelColumnLink[];
  csvFiles?: { name: string; total: number }[];
  sample: { position: number; source?: ImportSource; csvSource?: CsvSourceLocation; values: Record<string, unknown> }[];
  mapping: ImportMapping[];
  columns?: ColumnMeta[];
  script?: string;
}

export interface ImportResult {
  success: boolean;
  canceled?: boolean;
  filePath?: string;
  importedCount?: number;
  workbook?: ImportWorkbook;
  preview?: ImportPreview;
  review?: ImportReview;
  csvReview?: CsvReviewPage;
  csvTask?: CsvTaskInfo;
  resumeMatch?: ImportMatch;
  exportedCount?: number;
  reviewExpired?: boolean;
  canRemap?: boolean;
  error?: string;
}

export interface AppSettings {
  sidebarWidth?:number;
  pluginLocale?:string;
  theme: 'dark' | 'light';
  defaultPageSize: number;
  fontSize: number;
  confirmBeforeDestructive: boolean;
}

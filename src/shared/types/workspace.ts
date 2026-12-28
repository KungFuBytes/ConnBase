import type { DbType } from './connection';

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
  | 'ssh-sftp'
  | 'terminal';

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
  initialSql?: string;
  dirty?: boolean;
}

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
export type ImportFormat = 'csv' | 'json' | 'sql';

export interface ExportRequest {
  connectionId: string;
  dbType: DbType;
  database: string;
  schema?: string;
  tableOrCollection: string;
  format: ExportFormat;
  rows?: Record<string, unknown>[];
  exportWholeTable?: boolean;
}

export interface ExportResult {
  success: boolean;
  canceled?: boolean;
  filePath?: string;
  rowCount?: number;
  error?: string;
}

export interface ImportRequest {
  connectionId: string;
  dbType: DbType;
  database: string;
  schema?: string;
  tableOrCollection: string;
  format: ImportFormat;
  filePath?: string;
}

export interface ImportResult {
  success: boolean;
  canceled?: boolean;
  filePath?: string;
  importedCount?: number;
  error?: string;
}

export interface AppSettings {
  theme: 'dark' | 'light';
  defaultPageSize: number;
  fontSize: number;
  confirmBeforeDestructive: boolean;
}

import type { ExportFilter } from './workspace';

export interface TransferTable {
  connectionId: string;
  database: string;
  schema?: string;
  table: string;
}

export interface TransferMapping {
  source: string;
  target: string | null;
}

export type TransferRequest = { requestId: string } & (
  | { action: 'preview'; source: TransferTable; target: TransferTable; mapping: TransferMapping[]; filter?: ExportFilter }
  | { action: 'apply'; token: string; confirmTable: string }
);

export interface TransferResult {
  success: boolean;
  canceled?: boolean;
  error?: string;
  preview?: { token: string; total: number; sample: Record<string, unknown>[] };
  rowCount?: number;
}

export interface IoProgress {
  requestId: string;
  phase: 'preview' | 'write' | 'commit' | 'export';
  rows: number;
  total?: number;
}

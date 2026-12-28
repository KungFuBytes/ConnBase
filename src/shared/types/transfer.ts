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

export interface TransferItem {
  source: TransferTable;
  target: TransferTable;
  mapping: TransferMapping[];
  filter?: ExportFilter;
}

export type TransferRequest = { requestId: string } & (
  | ({ action: 'preview' } & TransferItem)
  | { action: 'apply'; token: string; confirmTable: string }
);

export interface TransferResult {
  success: boolean;
  canceled?: boolean;
  error?: string;
  preview?: { token: string; total: number; sample: Record<string, unknown>[] };
  rowCount?: number;
  reportToken?: string;
}

export const transferBatchLimit = 8;
export type TransferBatchRequest = {requestId:string} & (
  | {action:'preview'; items:TransferItem[]}
  | {action:'apply'; token:string; confirmTables:string[]}
  | {action:'retry'; reportToken:string}
);
export interface TransferCheck {
  sourceTable:string;
  targetTable:string;
  scope:'matching'|'table';
  expectedRows:number;
  verifiedRows:number | null;
  status:'committed'|'failed'|'unknown'|'stopped'|'not-run';
}
export interface TransferReport {
  reportToken:string;
  completedAt:string;
  checks:TransferCheck[];
}
export interface TransferBatchPreview {
  token:string;
  tables:Array<{ sourceTable:string; targetTable:string; total:number; sample:Record<string,unknown>[] }>;
}
export type TransferBatchResult =
  | {kind:'preview'; preview:TransferBatchPreview}
  | {kind:'report'; report:TransferReport}
  | {kind:'error'; message:string};

export interface IoProgress {
  requestId: string;
  phase: 'preview' | 'write' | 'commit' | 'export';
  rows: number;
  total?: number;
  tableIndex?: number;
}

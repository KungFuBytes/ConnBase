import type { ExportFilter } from './workspace';
import type { SqlMergeMode, SqlMergeObservation } from '../../../sdk/adapter';

export type TransferMode = 'append' | SqlMergeMode;
export type TransferDecision = SqlMergeObservation;
export type TransferCounts = Record<TransferDecision['action'], number>;
export interface TransferSummary {
  mode: TransferMode;
  counts: TransferCounts;
}
export interface TransferConversion {
  source:string;
  target:string;
  from:string;
  to:string;
  /** Original source values, aligned to the projected sample only. */
  samples:(string|number|null)[];
}
export interface TransferPreview extends TransferSummary {
  conversions?:TransferConversion[];
  selfReference:boolean;
  /** Non-null FK tuples on planned inserts and updates, including repeated references. */
  verifiedReferences:number;
  total: number;
  sample: Record<string, unknown>[];
  decisions: TransferDecision[];
}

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

export const replacePageSize=25;
export type ReplaceRequest={requestId:string} & (
  | {action:'preview';source:TransferTable;target:TransferTable;mapping:TransferMapping[]}
  | {action:'page';token:string;side:'before'|'after';offset:number}
  | {action:'apply';token:string;confirmTable:string;confirmRows:number}
);
export type ReplaceResult =
  | {kind:'preview';token:string;before:number;after:number;fields:string[];keys:string[];conversions?:Omit<TransferConversion,'samples'>[]}
  | {kind:'page';side:'before'|'after';offset:number;rows:Record<string,unknown>[]}
  | {kind:'done';deleted:number;inserted:number}
  | {kind:'error';message:string;unknown?:true};

export interface TransferItem {
  mode: TransferMode;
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
  preview?: TransferPreview & { token: string };
  rowCount?: number;
  reportToken?: string;
}

export const transferBatchLimit = 8;
export type TransferBatchRequest = {requestId:string} & (
  | {action:'preview'; items:TransferItem[]; atomic?:true}
  | {action:'preview-created'; reportToken:string; items:TransferItem[]; atomic?:true}
  | {action:'apply'; token:string; confirmTables:string[]; persist?:true; atomic?:true}
  | ({action:'resume'} & TransferRecoveryRef)
  | {action:'retry'; reportToken:string}
);
export interface TransferCheck extends TransferSummary {
  sourceTable:string;
  targetTable:string;
  scope:'matching'|'table';
  expectedRows:number;
  verifiedRows:number | null;
  status:'committed'|'failed'|'unknown'|'stopped'|'not-run';
}
export interface TransferReport {
  atomic?:true;
  failure?:{index:number;message:string};
  reportToken:string;
  completedAt:string;
  checks:TransferCheck[];
  recovery?:TransferRecoveryRef;
}
export interface TransferRecoveryRef {id:string; revision:string}
export interface TransferRecovery extends TransferRecoveryRef {
  updatedAt:string;
  active:boolean;
  entries:{item:TransferItem; status:TransferCheck['status']}[];
}
export type TransferRecoveryRequest =
  | {action:'list'}
  | ({action:'open'|'remove'} & TransferRecoveryRef);
export interface TransferBatchPreview {
  token:string;
  atomic?:{segments:number;first:{table:string;rows:number}[]};
  /** Confirmation order. Atomic batches may revisit a table across multiple segments. */
  tables:Array<TransferPreview & {
    sourceTable:string; targetTable:string; dependsOn:string[]; externalParents:string[];
    /** In-batch FK parents whose rows need not be written first for this plan. */
    satisfiedParents:string[];
  }>;
}
export type TransferBatchResult =
  | {kind:'preview'; preview:TransferBatchPreview}
  | {kind:'report'; report:TransferReport}
  | {kind:'error'; message:string; beforeWrite?:true};

export interface IoProgress {
  requestId: string;
  phase: 'preview' | 'write' | 'commit' | 'export';
  rows: number;
  total?: number;
  tableIndex?: number;
}

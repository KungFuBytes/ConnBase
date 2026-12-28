import type { TransferTable } from './transfer';

type Row = Record<string, unknown>;
export const comparisonLabels = {
  left: '仅左方', right: '仅右方', changed: '值不同', same: '相同', uncertain: '待核实',
};
export type ComparisonStatus = keyof typeof comparisonLabels;
export interface ComparedRow {
  key: Row;
  status: ComparisonStatus;
  different: string[];
  left?: Row;
  right?: Row;
}

export const differenceTypes = ['left', 'right', 'changed'] as const;
export type DifferenceType = typeof differenceTypes[number];
export type DifferenceFilter = { filter: DifferenceType | 'differences'; query: string };
export const comparisonPageSize = 50;
export const syncSelectionLimit = 500;
export interface SelectedSyncPreview {
  kind:'syncPreview';
  approval:string;
  expiresAt:number;
  production:boolean;
  insert:number;
  update:number;
  fields:string[];
  rows:({id:string;fields:string[]} & (
    | {action:'insert';ignoredValues:Row}
    | {action:'update'}
  ))[];
}
export const comparisonIdleMs = 15 * 60 * 1000;
export interface ComparisonKey { leftIndex: string; rightIndex: string; fields: string[] }
export type ComparisonMatch = { kind: 'primary' } | (ComparisonKey & { kind: 'unique'; stamp: string });
export interface ComparisonKeyChoices { kind: 'keys'; options: ComparisonKey[]; stamp: string }
export type SqliteComparisonPage = {
  action: 'sqlitePage'; source: TransferTable; names: string[]; keys: string[]; offset: number; limit: number;
};
export type LargeComparisonRequest = { requestId: string } & (
  | SqliteComparisonPage
  | { action: 'keys'; left: TransferTable; right: TransferTable }
  | { action: 'fields'; left: TransferTable; right: TransferTable; match: ComparisonMatch }
  | { action: 'compare'; left: TransferTable; right: TransferTable; match: ComparisonMatch; ignored: string[] }
  | (DifferenceFilter & { action: 'page'; token: string; page: number })
  | (DifferenceFilter & { action: 'export'; token: string; format: 'json' | 'xlsx' })
  | {action:'syncPreview';token:string;selected:string[];fields:string[]}
  | {action:'syncApply';token:string;approval:string;confirmTable:string}
  | { action: 'release'; token: string }
);

export interface ComparisonSummary {
  kind: 'report';
  match: ComparisonMatch;
  sync:{production:boolean;disabled?:string};
  token: string;
  counts: Record<DifferenceType | 'same', number>;
  keys: string[];
  fields: string[];
  ignored: string[];
  excluded: string[];
  leftRows: number;
  rightRows: number;
}
export interface ComparisonPage {
  kind: 'page';
  rowIds:(string|null)[];
  rows: ComparedRow[];
  page: number;
  matched: number;
}
export type LargeComparisonResult = ComparisonSummary | ComparisonPage | ComparisonKeyChoices
  | { kind: 'fields'; fields: string[] }
  | SelectedSyncPreview
  | {kind:'synced';insert:number;update:number}
  | { kind: 'sqlitePage'; rows: Row[] }
  | { kind: 'export'; rows: number; format: 'json' | 'xlsx' }
  | { kind: 'released' | 'canceled' }
  | { kind: 'error'; message: string };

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
export interface SelectedDeletePreview {
  kind:'deletePreview';
  approval:string;
  expiresAt:number;
  production:boolean;
  rows:{id:string;original:Row}[];
}
export interface SelectedSyncPreview {
  kind:'syncPreview';
  approval:string;
  expiresAt:number;
  production:boolean;
  insert:number;
  update:number;
  fields:string[];
  rows:({id:string;fields:string[];converted?:Record<string,string|number|null>} & (
    | {action:'insert';ignoredValues:Row}
    | {action:'update'}
  ))[];
}
export const comparisonIdleMs = 15 * 60 * 1000;
export type ComparisonColumn = { name:string; type:string; primaryKey:boolean };
/** Display labels for PostgreSQL arrays and custom types do not identify
 * their underlying types. Literal labels in enum/set definitions are case-sensitive. */
export function canPairColumns(a:ComparisonColumn,b:ComparisonColumn):boolean {
  const left=a.type.trim(),right=b.type.trim();
  if (!left || a.primaryKey!==b.primaryKey || /^(?:USER-DEFINED|ARRAY)$/i.test(left)) return false;
  return /['"`]/.test(left) ? left===right : left.toLowerCase()===right.toLowerCase();
}
export type ComparisonEngine = 'mysql'|'postgresql'|'sqlite';
export interface ComparisonConversion {
  engine: ComparisonEngine;
  from: string;
  to: string;
  kind: 'integer'|'text'|'integerToText'|'textToInteger'|'decimal'|'temporal';
}
export type ComparisonPair = { left:string; right:string; conversion?:ComparisonConversion };
export type ComparisonMapping = { kind:'names' } | {
  kind:'pairs'; key:'primary'|'unique'; stamp:string; pairs:ComparisonPair[];
} | {
  kind:'partial'; key:'unique'; stamp:string; pairs:ComparisonPair[];
  omitted:{left:string[];right:string[]};
};
export interface ComparisonMappingChoices {
  kind:'mapping'; engine:ComparisonEngine; stamp:string; left:ComparisonColumn[]; right:ComparisonColumn[];
}

/** Only mapped fields can be projected. Missing pairs never imply identity mappings. */
export function comparisonRightName(mapping:ComparisonMapping,left:string):string {
  if (mapping.kind==='names') return left;
  const pair=mapping.pairs.find(p=>p.left===left);
  if (!pair) throw Error('找不到右方对应列，请重新选择字段映射。');
  return pair.right;
}

export interface ComparisonKey { leftIndex: string; rightIndex: string; fields: string[] }
export type ComparisonMatch = { kind: 'primary' } | (ComparisonKey & { kind: 'unique'; stamp: string });
export interface ComparisonKeyChoices { kind: 'keys'; options: ComparisonKey[]; stamp: string }
export type SqliteComparisonPage = {
  action: 'sqlitePage'; source: TransferTable; names: string[]; keys: string[]; offset: number; limit: number;
};
export type LargeComparisonRequest = { requestId: string } & (
  | SqliteComparisonPage
  | { action: 'mapping'; left: TransferTable; right: TransferTable }
  | { action: 'keys'; left: TransferTable; right: TransferTable; mapping: ComparisonMapping }
  | { action: 'fields'; left: TransferTable; right: TransferTable; mapping: ComparisonMapping; match: ComparisonMatch }
  | { action: 'compare'; left: TransferTable; right: TransferTable; mapping: ComparisonMapping; match: ComparisonMatch; ignored: string[] }
  | (DifferenceFilter & { action: 'page'; token: string; page: number })
  | (DifferenceFilter & { action: 'export'; token: string; format: 'json' | 'xlsx' })
  | {action:'syncPreview';token:string;selected:string[];fields:string[]}
  | {action:'syncApply';token:string;approval:string;confirmTable:string}
  | {action:'deletePreview';token:string;selected:string[]}
  | {action:'deleteApply';token:string;approval:string;confirmTable:string;confirmRows:number}
  | { action: 'release'; token: string }
);

export interface ComparisonSummary {
  kind: 'report';
  mapping: ComparisonMapping;
  match: ComparisonMatch;
  sync:{production:boolean;disabled?:string};
  deletion?:{disabled?:string};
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
  deleteIds?:(string|null)[];
  rows: ComparedRow[];
  page: number;
  matched: number;
}
export type LargeComparisonResult = ComparisonSummary | ComparisonPage | ComparisonKeyChoices | ComparisonMappingChoices
  | { kind: 'fields'; fields: string[] }
  | SelectedSyncPreview
  | SelectedDeletePreview
  | {kind:'deleted';deleted:number}
  | {kind:'synced';insert:number;update:number}
  | { kind: 'sqlitePage'; rows: Row[] }
  | { kind: 'export'; rows: number; format: 'json' | 'xlsx' }
  | { kind: 'released' | 'canceled' }
  | { kind: 'error'; message: string };

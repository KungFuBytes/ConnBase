import type { ParameterType, SqlParameter } from '../utils/sqlParameters';

export interface DmlPreviewRequest {
  connectionId:string;
  database:string;
  sql:string;
  params:SqlParameter[];
  requestId:string;
}

interface PreviewTarget {
  target:string;
  production:boolean;
  readOnly:boolean;
  columns:Array<{name:string; primaryKey:boolean; proposed?:(string|null)[]; computed?:boolean}>;
  omittedColumns:number;
}
export interface InsertInput {
  type:ParameterType;
  value:string|null;
  truncated:boolean;
}

export type DmlPreview = PreviewTarget & (
  | {kind:'UPDATE'|'DELETE';unfiltered:boolean;matched:number;rows:Array<Array<string|null>>}
  | {kind:'INSERT';proposedRows:number;rows:InsertInput[][]}
);

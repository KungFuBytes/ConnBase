import type { SqlParameter } from '../utils/sqlParameters';

export interface DmlPreviewRequest {
  connectionId:string;
  database:string;
  sql:string;
  params:SqlParameter[];
  requestId:string;
}

export interface DmlPreview {
  kind:'UPDATE'|'DELETE';
  target:string;
  production:boolean;
  readOnly:boolean;
  unfiltered:boolean;
  matched:number;
  columns:Array<{name:string; primaryKey:boolean; proposed?:string|null}>;
  omittedColumns:number;
  rows:Array<Array<string|null>>;
}

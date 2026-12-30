export type QueryValue = string | number | boolean | null;
export interface QueryChange { name:string; value:QueryValue }
export interface QueryEditField extends QueryChange {
  type:string;
  kind:'text'|'integer'|'boolean';
  nullable:boolean;
}
export interface QueryEditPreview {
  token:string;
  target:string;
  production:boolean;
  keys:QueryChange[];
  fields:QueryEditField[];
}
export interface QueryEditRequest {
  source:string;
  row:number;
  token:string;
  changes:QueryChange[];
}

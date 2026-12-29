import type { ScriptResult } from './pluginScript';

export interface BindingRef {id:string;version:string;scriptHash:string}
export interface BindingSelection {
  database:string;
  schema?:string;
  table:string;
  columns:string[];
  limit?:number;
}
export interface BindingRequest {
  tool:BindingRef;
  role:string;
  connectionId:string;
  selection?:BindingSelection;
}
export interface BindingGrant extends BindingRequest { token:string }
export interface BindingRun {
  tool:BindingRef;
  tokens:string[];
  text:string;
  requestId:string;
}
export interface BindingApi {
  listBindings(tool:BindingRef):Promise<BindingGrant[]>;
  grantBinding(request:BindingRequest):Promise<BindingGrant>;
  revokeBinding(token:string):Promise<void>;
  runBound(request:BindingRun):Promise<ScriptResult>;
}

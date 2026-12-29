import type { ScriptResult } from './pluginScript';
import type { LocalTool, ToolBinding } from './localTools';

export interface BindingRef {id:string;version:string;scriptHash:string}
export type BindingTable=Pick<BindingSelection,'database'|'schema'|'table'>;
export interface BindingLaunch {id:string;connectionId:string;role:string;table?:BindingTable}
export function sameBindingTable(left:BindingTable|undefined,right:BindingTable) {
  return left?.database===right.database && left.schema===right.schema && left.table===right.table;
}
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
  planDatabase?:string;
}
export interface BindingGrant extends BindingRequest { token:string }
export type BindingReview = Pick<LocalTool,'id'|'name'|'version'|'author'> &
  Pick<ToolBinding,'role'|'label'|'access'> & Pick<BindingGrant,'token'|'selection'|'planDatabase'>;
export interface BindingRun {
  tool:BindingRef;
  tokens:string[];
  text:string;
  requestId:string;
}
export interface BindingApi {
  listBindings(tool:BindingRef):Promise<BindingGrant[]>;
  listConnectionBindings(connectionId:string):Promise<BindingReview[]>;
  grantBinding(request:BindingRequest):Promise<BindingGrant>;
  revokeBinding(token:string):Promise<void>;
  runBound(request:BindingRun):Promise<ScriptResult>;
}

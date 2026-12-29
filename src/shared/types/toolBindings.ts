import type { SqlRoutine } from '../../../sdk/adapter';
export type { SqlRoutine };
import type { ScriptResponse } from './pluginScript';
import type { LocalTool, ToolBinding } from './localTools';

export interface BindingRef {id:string;version:string;scriptHash:string}
export type BindingTable=Pick<BindingSelection,'database'|'schema'|'table'>;
export interface BindingLaunch {id:string;connectionId:string;role:string;workbenchId?:string;table?:BindingTable;routine?:SqlRoutine}
export function routineKey(r?:SqlRoutine) {
  return r && JSON.stringify([r.database,r.schema,r.packageName,r.type,r.name,r.signature]);
}
export function routineLabel(r:SqlRoutine) {
  return [r.database,r.schema,r.packageName,r.type==='procedure'?'存储过程':'函数',r.name+(r.signature??'')].filter(Boolean).join(' / ');
}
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
  routine?:SqlRoutine;
}
export interface BindingGrant extends BindingRequest { token:string }
export interface BindingActionRequest {
  tool:BindingRef;
  action:string;
  channel:import('./pluginScript').PluginChannel;
  tokens:string[];
}
export interface BindingPublication extends BindingActionRequest {
  target:string;
  label:string;
}
export type BindingReview = Pick<LocalTool,'id'|'name'|'version'|'author'> &
  Pick<ToolBinding,'role'|'label'|'access'> & Pick<BindingGrant,'token'|'selection'|'planDatabase'|'routine'>;
export interface BindingRun {
  workbenchId?:string;
  tool:BindingRef;
  tokens:string[];
  text:string;
  requestId:string;
}
export interface BindingApi {
  listBoundActions(tool:BindingRef):Promise<BindingPublication[]>;
  grantBoundAction(request:BindingActionRequest):Promise<BindingPublication>;
  revokeBoundAction(target:string):Promise<void>;
  listBindings(tool:BindingRef):Promise<BindingGrant[]>;
  listConnectionBindings(connectionId:string):Promise<BindingReview[]>;
  grantBinding(request:BindingRequest):Promise<BindingGrant>;
  revokeBinding(token:string):Promise<void>;
  runBound(request:BindingRun):Promise<ScriptResponse>;
}

import {connectionBindings,toolViews,type LocalTool} from './localTools';
import { scriptLimits, type ScriptResult } from './pluginScript';
import { pluginCatalog } from '../plugins/catalog';

export const snapshotLimits = { rows: 200, columns: 32, bytes: scriptLimits.maxTextBytes };

export interface SnapshotRequest {
  resultViewId?:string;
  source: string;
  kind: 'rows' | 'schema';
  rows: number[];
  columns: { index: number; rule: 'mask' | 'plain' }[];
  includeNames: boolean;
  tool: { id: string; version: string; scriptHash: string };
}

export interface SnapshotPreview {
  query?: true;
  token: string;
  target: string;
  recipients: string[];
  text: string;
  bytes: number;
  rowCount: number;
  columnCount: number;
  plainCount: number;
  includeNames: boolean;
}

export interface ToolQueryRequest {
  source: string;
  columns: number[];
  limit: number;
  tool: SnapshotRequest['tool'];
}

export interface TaskViewRequest {
  source:string;
  tool:SnapshotRequest['tool'];
  viewId:string;
}
export type TaskPreview=Pick<SnapshotPreview,'token'|'target'|'recipients'|'text'|'bytes'>;
export interface SnapshotApi {
  previewTask(request:TaskViewRequest):Promise<TaskPreview>;
  forgetTask(source:string):Promise<void>;
  previewToolQuery(request: ToolQueryRequest): Promise<SnapshotPreview>;
  previewSnapshot(request: SnapshotRequest): Promise<SnapshotPreview>;
  runSnapshot(token: string): Promise<ScriptResult>;
  revokeSnapshot(token: string): Promise<void>;
}

export function taskViews(installed:LocalTool[],source:string,output:ScriptResult['type']){
  return snapshotTools(installed).flatMap(tool=>toolViews(tool.extension,'task')
    .filter(view=>view.slot==='task' && view.source===source && view.output===output)
    .map(view=>({tool,view,key:tool.id+'/'+view.id})));
}

export function resultViews(installed:LocalTool[]) {
  return snapshotTools(installed).flatMap(tool=>toolViews(tool.extension,'result')
    .map(view=>({tool,view,key:tool.id+'/'+view.id})));
}

export function snapshotTools(installed: LocalTool[]) {
  const available = new Set(pluginCatalog(installed).filter(item => item.available && item.kind === 'tool').map(item => item.id));
  return installed.filter(tool => {
    const runtime = tool.extension?.runtime.type;
    return available.has(tool.id) && tool.script === 'extension' && !tool.connector && !!tool.scriptHash && !connectionBindings(tool.extension).length &&
      (runtime === 'quickjs' || runtime === 'wasm' || runtime === 'pipeline');
  });
}

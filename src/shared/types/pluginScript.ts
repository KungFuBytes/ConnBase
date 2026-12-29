import {actionGrant,actionGrants,toolActions,type ActionGrant} from '../utils/pluginActions';
import type { BinlogPage, BinlogRequest, BinlogEvent } from './binlog';
import type { BindingApi } from './toolBindings';
import {connectionBindings,panelServices,isPanelService,type PanelService,type LocalTool} from './localTools';

export type ScriptEvent = Pick<BinlogEvent, 'position' | 'endPosition' | 'serverId' | 'eventType' | 'operation' | 'database' | 'table'>;
export type ScriptInput = { text: string; events?: ScriptEvent[]; view?: import('./localTools').ViewContext }
  | ({text:string;events?:never;view?:never} & import('../../../sdk').ActionCall);
export type ScriptResult =
  | { type: 'text'; text: string }
  | { type: 'json'; value: unknown }
  | { type: 'table'; columns: string[]; rows: (string | number | boolean | null)[][] };

export interface ProtocolProfile {
  id:string;
  pluginId:string;
  name:string;
  host:string;
  port:number;
  connected:boolean;
}
export type PluginChannel = 'ai' | 'mcp' | 'cli';
export type PluginGrant = PluginChannel | ActionGrant | PanelService;

export function supportsGrant(tool:LocalTool,grant:PluginGrant){
  if(isPanelService(grant))return tool.script==='extension' && !!tool.scriptHash && !tool.connector &&
    panelServices(tool.extension).includes(grant);
  if(actionGrant(grant))return tool.script==='extension' && !!tool.scriptHash && !tool.connector &&
    actionGrants(tool.extension).includes(grant);
  return !toolActions(tool.extension).length && supportsChannel(tool,grant);
}

/** Eligibility is determined by the host. It does not confer permission to run. */
export function supportsChannel(tool:LocalTool, channel:PluginChannel): boolean {
  if (!tool.scriptHash || tool.connector || !['ai','mcp','cli'].includes(channel)) return false;
  if (tool.script==='mysql-binlog') return !tool.extension && channel!=='ai';
  if (tool.script!=='extension' || !tool.extension || connectionBindings(tool.extension).length) return false;
  const runtime=tool.extension.runtime.type;
  if(toolActions(tool.extension).length)return actionGrants(tool.extension,channel).length>0;
  return (runtime==='quickjs' || runtime==='wasm' || runtime==='pipeline') &&
    (channel!=='ai' || tool.extension.ai===true);
}

export type ExtensionAccess = {ai:boolean; mcp:boolean; cli:boolean; name?:string; program?:string} &
  Partial<Record<PanelService | ActionGrant,boolean>>;
export type PanelBounds={x:number;y:number;width:number;height:number};
export type PanelEntry={viewId:string;context?:string};
export type EditRoute={request:string} & (
  | {op:'chooseConnection'|'cancelEdit'}
  | {op:'editConnection';id:string;revisionAt:string;fields:import('../../../sdk').EditFields}
);
export type EditMessage=EditRoute & {toolId:string;revision:string};
export type EditAnswer={op:'select';id:string;revision:string}|{op:'opened'|'busy'|'cancel'|'closed'};
export type PanelDraft=Extract<EditMessage,{op:'editConnection'}> & {author:string};
export type PanelRoute={toolId:string;revision:string} & (
  | Extract<import('../../../sdk').WorkspaceCommand,{op:'openPanel'|'openWorkbench'}>
  | {op:'openFiles'|'cancelFiles';source:string}
);
export type PanelAction='palette'|'agent'|'return'|'closed'|'dismiss'|{title:string};
export interface PanelAiDraft {
  actions?:Array<{id:string;label:string}>;
  id:string;
  toolId:string;
  name:string;
  viewId:string|null;
  title:string;
  prompt:string;
  context:string;
  mode:'ask'|'agent';
  send:boolean;
}
export interface PanelSuggestions {
  name:string;
  generation:string;
  items:Array<{id:string;label:string}>;
}
export type PanelAiEvent={draft:PanelAiDraft}|{expired:string}|{refresh:string};

export interface ExtensionApi extends BindingApi {
  getAccess(id:string): Promise<ExtensionAccess>;
  setAccess(id:string,channel:PluginGrant,enabled:boolean): Promise<void>;
  bindProgram(id:string): Promise<void>;
  unbindProgram(id:string): Promise<void>;
  openPanel(id:string): Promise<void>;
  mountPanel(id:string,revision:string,entry?:PanelEntry):Promise<string>;
  placePanel(token:string,bounds:PanelBounds|null):Promise<void>;
  focusPanel(token:string):Promise<void>;
  releasePanel(token:string):Promise<void>;
  onPanelAction(listener:(token:string,action:PanelAction)=>void):()=>void;
  onPanelAi(listener:(event:PanelAiEvent)=>void):()=>void;
  panelSuggestions(token:string):Promise<PanelSuggestions|undefined>;
  selectSuggestion(token:string,generation:string,id:string):Promise<PanelAiDraft>;
  releaseConversation(id:string):Promise<void>;
  onPanelEdit(listener:(message:EditMessage)=>void):()=>void;
  answerPanelEdit(request:string,answer:EditAnswer):Promise<boolean>;
  onPanelRoute(listener:(route:PanelRoute)=>void):()=>void;
  protocolList(pluginId:string): Promise<ProtocolProfile[]>;
  protocolCount(): Promise<number>;
  onProtocolChange(listener:(pluginId:string,count:number)=>void): ()=>void;
  protocolSave(config:Omit<ProtocolProfile,'id'|'connected'>): Promise<ProtocolProfile>;
  protocolConnect(id:string): Promise<void>;
  protocolDisconnect(id:string): Promise<void>;
  protocolDelete(id:string): Promise<void>;
  protocolSend(id:string,text:string,requestId:string): Promise<ScriptResult>;
}

export interface ScriptRequest {
  workbenchId?:string;
  id: string;
  version: string;
  scriptHash: string;
  requestId: string;
  text: string;
  binlog?: BinlogRequest;
}
export interface ScriptResponse {
  result: ScriptResult;
  taskSource?:string;
  page?: BinlogPage;
}

export const scriptLimits = {
  maxTextBytes: 65536, maxInputBytes: 512 * 1024, maxResultBytes: 256 * 1024,
  maxColumns: 32, maxRows: 1000, maxDepth: 24, maxParallel: 2,
  memoryBytes: 16 * 1024 * 1024, stackBytes: 512 * 1024, executionMs: 2000, processMs: 5000,
} as const;

import type { BinlogEvent } from './binlog';
import type { DriverAction, ToolViews } from '../../../sdk/index';
import type { DbType, DriverField } from './connection';

export interface ConnectorSummary {
  driver: DbType;
  defaultPort: number;
}

export interface DriverProfile {
  kind: 'sql' | 'mongodb' | 'redis' | 'elasticsearch' | 'ssh' | 'filesystem';
  filesystems?:import('../../../sdk').FilesystemDeclaration[];
  transport: 'tcp' | 'file' | 'ssh' | 'standalone';
  accentColor: string;
  capabilities: string[];
  defaults?: { username?: string; database?: string };
  fields?: DriverField[];
  actions?: DriverAction[];
}

export interface DriverDescriptor extends ConnectorSummary {
  profile: DriverProfile;
}

export interface ToolBinding {
  role:string;
  label:string;
  targets:DbType[];
  capabilities:string[];
  access:'summary'|'schema'|'rows'|'plan'|'routine';
}

import type {PanelService,EventService,NetworkService,BrowserService} from '../../../sdk';
export type {PanelService,EventService} from '../../../sdk';
const fixedServices:Record<Exclude<PanelService,NetworkService|BrowserService>,{label:string;detail:string}>={
  'storage:local':{label:'面板存储',detail:'允许这个版本的面板在本机保存和读取最多 16 KiB 的设置。仅此插件包可用，撤销会关闭面板并保留已存内容。'},
  'events:connections':{label:'连接事件',detail:'连接打开、失败、断开和隧道中断，只含临时会话编号。'},
  'events:queries':{label:'查询事件',detail:'SQL 工作台的执行状态、语句序号和耗时，不含 SQL、参数、结果或报错原文。'},
  'events:transfers':{label:'传输事件',detail:'桌面数据任务的阶段和进度数字，不含路径、表名或数据。'},
  'events:ai':{label:'模型事件',detail:'模型任务的启停、工具调用和审批状态，不含对话内容、参数或结果。'},
  'events:plugins':{label:'插件事件',detail:'插件安装、启停、移除和面板开关状态，不含插件名称或标识。'},
  'clipboard:read':{label:'读取剪贴板',detail:'每次确认后把当前纯文本交给面板，可能包含密码或令牌。'},
  'clipboard:write':{label:'写入剪贴板',detail:'每次确认后用纯文本或 PNG 图片替换剪贴板内容，不能读取已有内容。'},
  'files:read':{label:'读取文件',detail:'面板可分块读取你选中的文件，或确认拖入的文件和文件夹。会提供文件名、大小和文件夹内的相对路径。'},
  'files:write':{label:'保存文件',detail:'每次在系统对话框中选择保存位置。完成后替换所选文件，取消保留原文件。'},
  'workspace:tabs':{label:'工作台标签',detail:'打开本插件声明的工作台和子面板，修改或关闭当前面板。撤销会关闭子面板。'},
  'workspace:files':{label:'打开文件服务',detail:'在主窗口提示你选择文件服务。插件不能读取连接、路径或文件。'},
  'ai:conversation':{label:'AI 会话与推荐问题',detail:'允许准备问题和数据快照。每次发送由你核对，插件看不到回复。调用本插件的计算工具需另行授权。'},
  'connections:edit':{label:'预填连接编辑',detail:'由你选择已保存的连接。插件只看可编辑的字段说明，可建议修改。测试、保存和连接均须你操作。'},
  'workspace:floating':{label:'置顶浮窗',detail:'打开本插件的置顶小窗，调整尺寸和位置。撤销会关闭这些浮窗。'},
  'panel:fullscreen':{label:'面板全屏',detail:'允许在面板中主动进入全屏。按 Esc 返回。置顶浮窗禁止全屏。'},
};
// Canonical ASCII DNS names only. No credentials, path, suffix matching or redundant default port.
const networkOrigin=/^network:https:\/\/(?=.{1,253}(?::|$))(?:(?!xn--)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?!(?:local|localhost|internal|localdomain|home|lan|arpa|onion|invalid|test)(?::|$))[a-z]{2,63}(?::(?!443$)(?:[1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5]))?$/;
export function isNetworkService(value:unknown):value is NetworkService{
  return typeof value==='string' && value.length<=275 && networkOrigin.test(value);
}
// The browser may have signed-in sessions. Its origins use a separate grant from public API reads.
const browserOrigin=/^browser:(?!(?:https:\/\/.+:443|http:\/\/.+:80)$)https?:\/\/(?:(?=.{1,253}(?::|$))(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*(?!(?:0x[0-9a-f]*|[0-9]+)(?::|$))[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?|(?:(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])|\[(?=[0-9a-f]*:)[0-9a-f:]{2,39}\])(?::(?:[1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5]))?$/;
export function isBrowserService(value:unknown):value is BrowserService{
  if(typeof value!=='string' || value.length>275 || !browserOrigin.test(value))return false;
  const origin=value.slice(8);
  try{return new URL(origin).origin===origin;}catch{return false;}
}
export function serviceInfo(service:PanelService){
  if(isBrowserService(service))return {label:'浏览器打开 '+service.slice(8),
    detail:'每次显示完整网址，确认后交给系统浏览器。网页可能使用浏览器中的登录状态，插件无法读取网页内容。'};
  if(isNetworkService(service))return {label:'访问 '+service.slice(8),
    detail:'每次请求前确认完整网址和发送内容。该站点可收到你批准发送的数据。撤销将中止当前请求。'};
  return fixedServices[service];
}
export function isPanelService(value:unknown):value is PanelService{
  return typeof value==='string' && (Object.hasOwn(fixedServices,value) || isNetworkService(value) || isBrowserService(value));
}
export function isEventService(value:unknown):value is EventService{
  return isPanelService(value) && value.startsWith('events:');
}
export function isClipboardService(value:unknown):value is import('../../../sdk').ClipboardService{
  return value==='clipboard:read' || value==='clipboard:write';
}
export function isWorkspaceService(value:unknown):value is import('../../../sdk').WorkspaceService{
  return value==='workspace:tabs' || value==='workspace:files' || value==='workspace:floating' ||
    value==='connections:edit' || value==='ai:conversation';
}
export function isFileService(value:unknown):value is import('../../../sdk').FileService{
  return value==='files:read' || value==='files:write';
}
export function validPanelServices(items:unknown):items is PanelService[]{
  return Array.isArray(items) && items.length>0 && items.length<=Object.keys(fixedServices).length+64+8 &&
    new Set(items).size===items.length && Array.from(items).every(isPanelService) &&
    items.filter(isNetworkService).length<=64 && items.filter(isBrowserService).length<=8;
}
export function panelServices(ext?:PluginExtension):PanelService[]{
  const runtime=ext?.runtime;
  if(!ext?.ui || (runtime?.type!=='quickjs' && runtime?.type!=='wasm') || runtime.bindings)return [];
  return runtime.services??[];
}

export type ExtensionRuntime =
  | { type: 'quickjs'; entry: 'index.mjs'; bindings?:ToolBinding[]; views?:ToolViews; services?:PanelService[]; actions?:import('../../../sdk').ToolAction[] }
  | { type: 'wasm'; entry: 'index.wasm'; bindings?:ToolBinding[]; views?:ToolViews; services?:PanelService[]; actions?:import('../../../sdk').ToolAction[] }
  | { type: 'protocol'; entry: 'index.mjs'; defaultPort: number; tls: boolean; deviceModels?: string[] }
  | { type: 'pipeline'; steps: { id: string; version: string }[] }
  | import('../../../sdk').StdioRuntime;

export interface PluginExtension {
  runtime: ExtensionRuntime;
  ui: boolean;
  ai: boolean;
}

export type {ToolView, ViewContext} from '../../../sdk/index';
export function toolViews(extension:PluginExtension|undefined,slot?:ToolViews[number]['slot']) {
  const runtime=extension?.runtime;
  if(runtime?.type!=='quickjs' && runtime?.type!=='wasm')return [];
  return runtime.views?.filter(item=>!slot || item.slot===slot)??[];
}

export function connectionBindings(ext?:PluginExtension):ToolBinding[] {
  const rt=ext?.runtime;
  return (rt?.type==='quickjs'||rt?.type==='wasm') && rt.bindings ? rt.bindings : [];
}

export function bindingTargets(ext:PluginExtension):DbType[] {
  return [...new Set(connectionBindings(ext).flatMap(role=>role.targets))];
}

export function extensionPermissions(ext: PluginExtension): string[] {
  const permissions: string[] = [];
  const roles=connectionBindings(ext);
  if (roles.length) permissions.push('connections:bind');
  if (roles.some(r=>r.access==='schema'||r.access==='routine')) permissions.push('schema:read');
  if (roles.some(r=>r.access==='rows')) permissions.push('data:read');
  if (roles.some(r=>r.access==='plan')) permissions.push('plans:read');
  if (ext.runtime.type === 'protocol') permissions.push('network:connection');
  if (ext.runtime.type === 'stdio') permissions.push('process:local');
  if (ext.ui) permissions.push('ui:panel');
  permissions.push(...panelServices(ext));
  if (ext.ai) permissions.push('ai:tool');
  return permissions;
}

export type ScriptProfile = 'mysql-binlog' | 'extension';

export function isScriptProfile(value: unknown): value is ScriptProfile {
  return value === 'mysql-binlog' || value === 'extension';
}

/** Only data crosses the IPC boundary. A local tool never receives a driver or credentials. */
export interface PublisherStatus {serial:number;releases:number;revokedKeys:number;revokedVersions:number}
export interface LocalTool {
  publisher?:import('../../../sdk').ToolPublisher;
  publisherBlock?:string;
  localizations?:import('../../../sdk').PluginLocalizations;
  assets?:string[];
  id: string;
  name: string;
  description: string;
  version: string;
  minAppVersion: string;
  author: string;
  enabled: boolean;
  /** 经过验签的驱动描述，不包含入口源码。 */
  connector?: DriverDescriptor;
  /** Binlog 脚本的摘要对应 index.mjs，扩展摘要对应整个原始 CBP。 */
  script?: ScriptProfile;
  scriptHash?: string;
  extension?: PluginExtension;
  filter: {
    database?: string;
    table?: string;
    operation?: 'INSERT' | 'UPDATE' | 'DELETE';
  };
}

export type OfficialSource = 'offline' | 'github' | 'gitee';
export interface OfficialEntry {
  id:string;
  version:string;
  sha256:string;
  tool?:LocalTool;
  problem?:string;
}
export interface CatalogStatus {
  serial:number;
  releases:number;
  revokedKeys:number;
  revokedVersions:number;
}

export type CatalogUpdate=CatalogStatus & {blocked:string[];cleanupFailed?:boolean};

export interface CatalogFeedState {
  url:string|null;
  running:boolean;
  invalid?:boolean;
  checkedAt?:number;
  nextAt?:number;
  error?:string;
}

export interface PackageReceipt {
  publisher?:import('../../../sdk').ToolPublisher;
  sha256:string;
  signed:boolean;
  source:string;
}

export interface ToolPreview {
  packageHash?:string;
  integrity?:{source:OfficialSource;sha256:string};
  token: string;
  tool: LocalTool;
  warning?: string;
}

/** MySQL identifier case sensitivity depends on the server. Match only exact, known values. */
export function matchesFilter(event: BinlogEvent, filter: LocalTool['filter']): boolean {
  if (filter.database === undefined && filter.table === undefined && filter.operation === undefined) return false;
  return (filter.database === undefined || filter.database === event.database)
    && (filter.table === undefined || filter.table === event.table)
    && (filter.operation === undefined || filter.operation === event.operation);
}

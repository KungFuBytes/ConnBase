import {dataAvailable} from '../desktop';
import {fileTab,defaultFiles} from '../components/workbench/fileTab';
import { independentServices, offersConnection, isBinlogTool, connectorFor, matchingConnectors, matchingConnections, toolRequirements, enabledConnectors, pluginCatalog, type Plugin, type ToolPlugin } from '../../shared/plugins/catalog';
import {connectionBindings,toolViews,panelServices,type LocalTool} from '../../shared/types/localTools';
import type {PanelEntry} from '../../shared/types/pluginScript';
import {defaultPluginLocale,localizedTool,validPluginLocale} from '../../shared/plugins/localization';
import {routineKey,routineLabel,type BindingLaunch} from '../../shared/types/toolBindings';
import type {StandaloneFileTab,ToolWorkspaceTab} from '../../shared/types/workspace';
import type { BinlogLocation } from '../../shared/types/workspace';
import type { BinlogTable } from '@workbench/renderer/components/tools/binlogScope';
import { create } from 'zustand';
import { v4 as uuidv4 } from 'uuid';
import type {
  AgentConfig,
  AgentContextHint,
  BinlogEvidence,
  BinlogSnapshot,
  McpBridgeStatus,
  ModelProfile,
} from '../../shared/types/agent';
import type {
  ActiveConnectionState,
  ConnectionConfig,
  ConnectionGroup,
} from '../../shared/types/connection';
import type { DatabaseTree, TableStructure } from '../../shared/types/database';
import type { EsIndexMeta, MongoDatabaseMeta, RedisDbMeta } from '../../shared/types/nosql';
import type {
  AppSettings,
  HistoryEntry,
  SavedSnippet,
  WorkspaceTab,
} from '../../shared/types/workspace';
import { formatError } from '../../shared/utils/formatters';
import { analysisQuestion, binlogStats, toolRevision } from '../../shared/utils/binlogAnalysis';
import { isSqlDb } from '../../shared/utils/sqlUtils';
import { getApi, isElectronAvailable } from '../services/api';
import { dependencyStatus, type DependencyRequest, type DependencyTask } from './dependency';

export type AgentModalTab = 'models' | 'mcp' | 'xinchuang' | 'audit';

export interface ToastItem {
  id: string;
  level: 'info' | 'success' | 'warning' | 'error';
  title: string;
  detail?: string;
}

export type DesktopPage = 'workbench' | 'tools' | 'extensions';

interface AppStoreState {
  page: DesktopPage;
  protocolPluginId:string|null;
  bindingLaunch?:BindingLaunch;
  launchBinding:(target:BindingLaunch)=>void;
  openToolWorkbench:(id:string,viewId:string,initial?:BindingLaunch)=>void;
  openPanelTab:(id:string,entry?:PanelEntry)=>void;
  setPanelTitle:(id:string,title:string)=>void;
  openProtocol:(id:string)=>void;
  dependency?: DependencyTask;
  focusPlugin?: string;
  resolveDependency: (request: DependencyRequest) => void;
  returnFromDependency: (cancel?: boolean) => void;
  navigate: (page: DesktopPage) => void;
  plugins: Plugin[];
  newConnection: (pluginId: string, tool?: ToolPlugin, binding?:{role:string;created:(id:string)=>void}) => void;
  connectionTool?: Pick<ToolPlugin, 'id' | 'version'> & {binding?:{role:string;created:(id:string)=>void}};
  requestedConnector: string | null;
  localTools: LocalTool[];
  toolManifests: LocalTool[];
  setPluginLocale: (value:string)=>Promise<void>;
  setLocalTools: (tools: LocalTool[]) => void;
  openBinlog: (connectionId: string, toolId?: string, at?: BinlogLocation, target?: BinlogTable) => void;
  ready: boolean;
  electronMode: boolean;
  connections: ConnectionConfig[];
  groups: ConnectionGroup[];
  tagNames: string[];
  statuses: Record<string, ActiveConnectionState>;
  sqlTrees: Record<string, DatabaseTree>;
  mongoTrees: Record<string, MongoDatabaseMeta[]>;
  redisTrees: Record<string, RedisDbMeta[]>;
  esTrees: Record<string, EsIndexMeta[]>;
  tableStructures: Record<string, TableStructure>;
  loadingSchemas: Record<string, boolean>;

  tabs: (WorkspaceTab|ToolWorkspaceTab|StandaloneFileTab)[];
  gridCloseRequest?: { id: string; target: 'tab' | 'window' | 'reload' };
  requestGridClose: (id: string, target: 'tab' | 'window' | 'reload') => void;
  cancelGridClose: () => void;
  activeTabId: string | null;
  selectedConnectionId: string | null;

  history: HistoryEntry[];
  snippets: SavedSnippet[];
  settings: AppSettings;

  sidebarTab: 'explorer' | 'history' | 'snippets';
  sidebarVisible: boolean;
  connectionModalOpen: boolean;
  connectionImportOpen: boolean;
  editingConnection: ConnectionConfig | null;
  panelDraft?: import('../../shared/types/pluginScript').PanelDraft;
  commandPaletteOpen: boolean;
  agentPanelOpen: boolean;
  agentModalOpen: boolean;
  agentModalTab: AgentModalTab;
  agentConfig: AgentConfig | null;
  mcpStatus: McpBridgeStatus | null;
  agentPendingPrompt: { text: string; context?: AgentContextHint; autoSend?: boolean; binlog?: BinlogSnapshot } | null;
  toasts: ToastItem[];

  // Actions
  bootstrap: () => Promise<void>;
  refreshSyncedWorkspace:()=>Promise<void>;
  setSidebarTab: (tab: 'explorer' | 'history' | 'snippets') => void;
  toggleSidebar: () => void;
  openConnectionModal: (conn?: ConnectionConfig | null, tool?: ToolPlugin, draft?: import('../../shared/types/pluginScript').PanelDraft) => void;
  closeConnectionModal: () => void;
  setCommandPaletteOpen: (open: boolean) => void;
  toggleAgentPanel: (force?: boolean) => void;
  setAgentModalOpen: (open: boolean, initialTab?: AgentModalTab) => void;
  openAgentWithPrompt: (text: string, context?: AgentContextHint, autoSend?: boolean) => void;
  openBinlogAnalysis: (input: BinlogEvidence) => void;
  consumeAgentPendingPrompt: () => void;
  loadAgentConfig: () => Promise<void>;
  refreshMcpStatus: () => Promise<McpBridgeStatus | null>;
  saveAgentConfig: (patch: Partial<AgentConfig>) => Promise<AgentConfig>;
  saveAgentProfile: (profile: ModelProfile) => Promise<AgentConfig>;
  deleteAgentProfile: (profileId: string) => Promise<AgentConfig>;
  selectConnection: (id: string | null) => void;

  saveConnection: (config: ConnectionConfig, groupName?: string) => Promise<ConnectionConfig>;
  duplicateConnection: (conn: ConnectionConfig) => Promise<void>;
  deleteConnection: (id: string) => Promise<void>;
  exportConnections: () => Promise<void>;
  importConnections: () => void;
  importConnectionBackup: () => Promise<void>;
  saveGroup: (group: ConnectionGroup) => Promise<ConnectionGroup>;
  deleteGroup: (id: string) => Promise<void>;

  connect: (id: string) => Promise<boolean>;
  disconnect: (id: string) => Promise<void>;
  forgetConnectionSession: (id: string) => void;
  refreshSchema: (id:string, invalidateStructures?:boolean, origin?:'manual'|'automatic')=>Promise<void>;
  loadTableStructure: (
    connectionId: string,
    database: string,
    table: string,
    schema?: string,
    force?: boolean
  ) => Promise<TableStructure | null>;

  openIndependentFiles:(pluginId:string,providerId:string,fresh?:boolean)=>void;
  openTab: (tab: Omit<WorkspaceTab, 'id'>, dedupe?: boolean) => string;
  closeTab: (id: string) => void;
  closeOtherTabs: (id: string) => void;
  setActiveTab: (id: string | null) => void;
  updateTab: (id: string, patch: Partial<WorkspaceTab>) => void;

  recordHistory: (entry: Omit<HistoryEntry, 'id' | 'executedAt'>) => Promise<void>;
  clearHistory: () => Promise<void>;
  saveSnippet: (snippet: SavedSnippet) => Promise<void>;
  deleteSnippet: (id: string) => Promise<void>;

  toggleTheme: () => Promise<void>;
  updateSettings: (patch: Partial<AppSettings>) => Promise<void>;

  pushToast: (toast: Omit<ToastItem, 'id'>) => void;
  dismissToast: (id: string) => void;
}

const catalogReads=new Map<string,symbol>();
const columnReads=new Map<string,symbol>();
function cachePrefix(id:string) {
  return id.replaceAll('%','%25').replaceAll(':','%3A')+'::';
}

export function structureCacheKey(
  connectionId: string,
  database: string,
  table: string,
  schema?: string
): string {
  return cachePrefix(connectionId)+JSON.stringify([database,schema,table]);
}

function withoutStructures(state: AppStoreState, id:string) {
  const prefix=cachePrefix(id);
  for (const key of columnReads.keys()) if (key.startsWith(prefix)) columnReads.delete(key);
  return Object.fromEntries(Object.entries(state.tableStructures).filter(([key])=>!key.startsWith(prefix)));
}

export function pendingSqlDraft(tab: WorkspaceTab|ToolWorkspaceTab|StandaloneFileTab) {
  return (tab.kind === 'sql-table' || tab.kind === 'sql-query') && tab.dirty === true;
}

/** Recheck every tab after each asynchronous save, commit or discard. */
export function continueWorkspaceClose(target: 'window' | 'reload') {
  const state = useAppStore.getState();
  const tx = state.tabs.find(t => t.transactionOpen);
  if (tx) {
    state.setActiveTab(tx.id);
    state.pushToast({level:'warning',title:'请先提交或回滚手动事务。'});
    return;
  }
  const remaining = state.tabs.find(pendingSqlDraft);
  if (remaining) state.requestGridClose(remaining.id, target);
  else {
    getApi().window.reportGridDrafts(false);
    if (target === 'window') void getApi().window.close();
    else window.location.reload();
  }
}

function pendingGrid(state: AppStoreState, connectionId: string) {
  return state.tabs.find(t => t.connectionId === connectionId && t.kind === 'sql-table' && t.dirty);
}

function protectConnection(state: AppStoreState, connectionId: string) {
  const active = state.tabs.find(t => t.connectionId === connectionId && t.transactionOpen);
  if (active) {
    state.setActiveTab(active.id);
    state.pushToast({level:'warning', title:'请先提交或回滚当前手动事务。'});
    return true;
  }
  const tab = pendingGrid(state, connectionId);
  if (!tab) return false;
  state.setActiveTab(tab.id);
  state.pushToast({ level: 'warning', title: `请先提交或放弃「${tab.title}」的表格变更。` });
  return true;
}

export const useAppStore = create<AppStoreState>((set, get) => ({
  ready: false,
  electronMode: isElectronAvailable(),
  connections: [],
  groups: [],
  tagNames: [],
  statuses: {},
  sqlTrees: {},
  mongoTrees: {},
  redisTrees: {},
  esTrees: {},
  tableStructures: {},
  loadingSchemas: {},

  tabs: [],
  activeTabId: null,
  selectedConnectionId: null,

  history: [],
  snippets: [],
  settings: {
    theme: 'light',
    defaultPageSize: 100,
    fontSize: 13,
    confirmBeforeDestructive: true,
  },

  sidebarTab: 'explorer',
  sidebarVisible: false,
  connectionModalOpen: false,
  connectionImportOpen: false,
  editingConnection: null,
  commandPaletteOpen: false,
  agentPanelOpen: false,
  agentModalOpen: false,
  agentModalTab: 'models',
  agentConfig: null,
  mcpStatus: null,
  page: 'workbench',
  protocolPluginId:null,
  launchBinding:bindingLaunch=>{
    const tool=get().localTools.find(t=>t.id===bindingLaunch.id);
    if(bindingLaunch.workbenchId!==undefined)
      return get().openToolWorkbench(bindingLaunch.id,bindingLaunch.workbenchId,bindingLaunch);
    if(toolViews(tool?.extension,'workbench').length)return;
    get().navigate('tools');
    set({bindingLaunch});
  },
  setPanelTitle:(id,title)=>set(s=>({tabs:s.tabs.map(t=>
    t.kind==='plugin' && t.viewId===null && t.id===id?{...t,title}:t)})),
  openIndependentFiles:(pluginId,providerId,fresh=false)=>{
    const {tabs,localTools,plugins}=get();
    const service=independentServices(plugins).find(({plugin,provider})=>plugin.id===pluginId && provider.id===providerId);
    const item=localTools.find(t=>t.id===pluginId);
    if(!service || !item)return;
    const revision=toolRevision(item);
    const existing=!fresh && tabs.find(t=>t.kind==='standalone-files' && t.toolId===pluginId &&
      t.providerId===providerId && t.revision===revision);
    const tab:StandaloneFileTab={kind:'standalone-files',id:existing?existing.id:uuidv4(),toolId:pluginId,
      revision,providerId,title:service.provider.label+' · '+item.name};
    set({page:'workbench',bindingLaunch:undefined,agentPanelOpen:false,dependency:undefined,
      activeTabId:tab.id,selectedConnectionId:null,...(!existing && {tabs:[...tabs,tab]})});
  },
  openPanelTab:(id,entry)=>{
    const {tabs,localTools,plugins}=get();
    const tool=localTools.find(item=>item.id===id);
    if(!tool?.extension?.ui || !tool.scriptHash || connectionBindings(tool.extension).length ||
      !plugins.some(p=>p.id===id && p.kind==='tool' && p.available))return;
    const revision=toolRevision(tool);
    const label=entry?toolViews(tool.extension,'workbench').find(v=>v.id===entry.viewId)?.label:'面板';
    if(!label || (entry && !panelServices(tool.extension).includes('workspace:tabs')))return;
    const existing=tabs.find(t=>t.kind==='plugin' && t.viewId===null && t.revision===revision &&
      t.entry?.viewId===entry?.viewId);
    const tab:ToolWorkspaceTab={kind:'plugin',id:existing?.id??uuidv4(),toolId:id,viewId:null,
      title:tool.name+' · '+label,revision,...(entry && {entry})};
    set({page:'workbench',bindingLaunch:undefined,agentPanelOpen:false,dependency:undefined,
      activeTabId:tab.id,selectedConnectionId:null,...(!existing && {tabs:[...tabs,tab]})});
  },
  openToolWorkbench:(id,viewId,initial)=>{
    const {tabs,localTools,plugins,connections}=get();
    const tool=localTools.find(t=>t.id===id);
    const plugin=plugins.find(p=>p.id===id);
    const label=toolViews(tool?.extension,'workbench').find(view=>view.id===viewId)?.label;
    if(initial && initial.workbenchId!==viewId)return;
    if(!tool?.scriptHash || !label || plugin?.kind!=='tool' || !plugin.available)return;
    const connection=initial && connections.find(c=>c.id===initial.connectionId);
    const role=connectionBindings(tool.extension).find(r=>r.role===initial?.role);
    const table=initial?.table;
    const routine=initial?.routine;
    if(routine && (role?.access!=='routine' || table))return;
    if(initial && (initial.id!==id || !connection || !role || (table && role.access!=='schema' && role.access!=='rows') ||
      !matchingConnections(plugins,plugin,[connection],role.role).length))return;
    const revision=toolRevision(tool);
    const existing=tabs.find(t=>t.kind==='plugin' && t.revision===revision && t.viewId===viewId &&
      t.connectionId===connection?.id && t.initial?.role===initial?.role &&
      t.initial?.table?.database===table?.database && t.initial?.table?.schema===table?.schema &&
      t.initial?.table?.table===table?.table && routineKey(t.initial?.routine)===routineKey(routine));
    const title=[label,role?.label,connection?.name,table?.database,table?.schema,table?.table,
      routine && routineLabel(routine)].filter(Boolean).join(' · ');
    const tab:ToolWorkspaceTab={kind:'plugin',id:existing?.id??uuidv4(),toolId:id,viewId,title,revision,
      ...(connection && {connectionId:connection.id,dbType:connection.type,initial})};
    set({page:'workbench',bindingLaunch:undefined,agentPanelOpen:false,dependency:undefined,
      activeTabId:tab.id,selectedConnectionId:connection?.id??null,...(!existing && {tabs:[...tabs,tab]})});
  },
  openProtocol: id => {
    if (!get().plugins.some(p=>p.kind==='protocol' && p.id===id && p.available)) {
      get().navigate('extensions');
      return;
    }
    set({page:'tools',protocolPluginId:id,bindingLaunch:undefined,agentPanelOpen:false});
  },
  navigate: page => set(s => ({
    page, bindingLaunch:undefined, protocolPluginId:null, agentPanelOpen: false,
    sidebarTab: page === 'workbench' && s.sidebarTab === 'history' ? 'explorer' : s.sidebarTab,
    dependency: page === 'extensions' && s.page === 'extensions' ? s.dependency : undefined, focusPlugin:undefined,
  })),
  resolveDependency: request => set(s => ({
    dependency: { ...request, back:s.page },
    page:'extensions', agentPanelOpen:false,
  })),
  returnFromDependency: cancel => {
    const { dependency, plugins, localTools, openBinlog } = get();
    if (!dependency || (!cancel && dependencyStatus(dependency, localTools, plugins))) return;
    set({ dependency: undefined, page: dependency.back, focusPlugin:dependency.parentId });
    if (!cancel && dependency.binlog) {
      const { connectionId, toolId, at, target } = dependency.binlog;
      openBinlog(connectionId, toolId, at, target);
    }
  },
  localTools: [],
  toolManifests: [],
  setPluginLocale:async value=>{
    if(!validPluginLocale(value))throw Error('请选择有效的插件语言');
    if(isElectronAvailable())await getApi().workspace.saveSettings({pluginLocale:value});
    set(s=>({settings:{...s.settings,pluginLocale:value}}));
    get().setLocalTools(get().toolManifests);
  },
  plugins: pluginCatalog(),
  requestedConnector: null,
  setLocalTools: (toolManifests) => {
    const locale=get().settings.pluginLocale??defaultPluginLocale;
    const localTools=toolManifests.map(t=>localizedTool(t,locale));
    const plugins = pluginCatalog(localTools);
    const independent=independentServices(plugins);
    set(s=>{
      const tabs=s.tabs.filter(t=>{
        if(t.kind==='standalone-files')return independent.some(({plugin,provider})=>
          plugin.id===t.toolId && provider.id===t.providerId &&
          localTools.some(item=>item.id===plugin.id && toolRevision(item)===t.revision));
        if(t.kind!=='plugin')return true;
        const tool=localTools.find(row=>row.id===t.toolId);
        return tool && toolRevision(tool)===t.revision &&
          (t.viewId===null?tool.extension?.ui && (!t.entry || (panelServices(tool.extension).includes('workspace:tabs') &&
            toolViews(tool.extension,'workbench').some(v=>v.id===t.entry?.viewId))):
            toolViews(tool.extension,'workbench').some(v=>v.id===t.viewId)) &&
          plugins.some(p=>p.id===t.toolId && p.available && p.kind==='tool');
      });
      for(let i=0;i<tabs.length;i++){
        const tab=tabs[i];
        if(tab.kind==='standalone-files'){
          const service=independent.find(({plugin,provider})=>plugin.id===tab.toolId && provider.id===tab.providerId)!;
          const title=service.provider.label+' · '+service.plugin.name;
          if(tab.title!==title)tabs[i]={...tab,title};
          continue;
        }
        if(tab.kind!=='plugin' || tab.viewId===null)continue;
        const tool=localTools.find(row=>row.id===tab.toolId)!;
        const label=toolViews(tool.extension,'workbench').find(v=>v.id===tab.viewId)!.label;
        const initial=tab.initial,table=initial?.table;
        const role=connectionBindings(tool.extension).find(r=>r.role===initial?.role);
        const name=s.connections.find(c=>c.id===tab.connectionId)?.name;
        const title=[label,role?.label,name,table?.database,table?.schema,table?.table,
          initial?.routine && routineLabel(initial.routine)].filter(Boolean).join(' · ');
        if(tab.title!==title)tabs[i]={...tab,title};
      }
      if(tabs.length===s.tabs.length)return {toolManifests,localTools,plugins,tabs};
      const active=tabs.find(t=>t.id===s.activeTabId)??tabs.at(-1);
      return {toolManifests,localTools,plugins,tabs,activeTabId:active?.id??null,
        ...(active?.id!==s.activeTabId && {selectedConnectionId:active?.connectionId??null})};
    });
    for (const conn of get().connections) {
      if (get().statuses[conn.id] && !connectorFor(plugins,conn)?.available) get().forgetConnectionSession(conn.id);
    }
  },
  newConnection: (pluginId, tool, binding) => {
    const {plugins} = get();
    const choices = tool ? matchingConnectors(plugins, tool,binding?.role) : enabledConnectors(plugins);
    if (!choices.some(p => p.id === pluginId)) {
      get().pushToast({level:'warning', title:'连接器不可用，请在扩展中心检查插件。'});
      return;
    }
    set({ requestedConnector:pluginId, editingConnection:null, panelDraft:undefined, connectionModalOpen:true,
      connectionTool:tool && {id:tool.id, version:tool.version,...(binding && {binding})} });
  },
  openBinlog: (connectionId, toolId, at, target) => {
    if(!dataAvailable){get().navigate('extensions');get().pushToast({level:'info', title:'请先安装数据工作台'});return;}
    const { connections, plugins, openTab, pushToast } = get();
    const connection = connections.find(c => c.id === connectionId && c.type === 'mysql');
    if (!connection) {
      pushToast({level: 'warning', title: '请先选择有效的 MySQL 连接'});
      get().navigate('tools');
      return;
    }
    const tool = plugins.find(item => item.id === toolId);
    const connector = connectorFor(plugins,connection);
    if (!connector?.available && connection.connectorId && toolId) {
      get().resolveDependency({
        id: connection.connectorId, driver:'mysql', taskName: tool?.name ?? 'Binlog',
        requirements:tool?.kind === 'tool' ? toolRequirements(tool) : undefined,
        binlog: { connectionId, toolId, at, target },
      });
      return;
    }
    if (connector?.available && toolId && (!tool?.available || !isBinlogTool(tool))) {
      get().resolveDependency({ id:toolId, taskName:'Binlog', binlogTool:true, binlog:{connectionId,toolId,at,target} });
      return;
    }
    if (!connector || tool?.kind !== 'tool' || !isBinlogTool(tool) ||
        !matchingConnectors(plugins,tool).includes(connector)) {
      pushToast({level: 'warning', title: tool?.reason || '此连接不支持 Binlog 读取，请选择兼容的 MySQL 连接。'});
      get().navigate('extensions');
      return;
    }
    openTab({
      kind: 'binlog', connectionId, dbType: 'mysql', toolId, binlog: at,
      database: target?.database, table: target?.table,
      title: tool.name + ' · ' + connection.name + (target ? ' · ' + target.database + '.' + target.table : ''),
    }, !at);
  },
  agentPendingPrompt: null,
  toasts: [],

  refreshSyncedWorkspace:async()=>{
    const api=getApi();
    const [catalog,snippets,settings,agentConfig]=await Promise.all([
      api.connections.list(),api.workspace.getSnippets(),api.workspace.getSettings(),api.agent.getConfig(),
    ]);
    applyTheme(settings.theme);
    set(s=>({...catalog,snippets,settings,agentConfig,sidebarVisible:s.sidebarVisible || (!s.connections.length && !!catalog.connections.length)}));
    get().setLocalTools(get().toolManifests);
  },

  bootstrap: async () => {
    const isElectron = isElectronAvailable();
    if (!isElectron) {
      set({ ready: true, electronMode: false });
      return;
    }

    try {
      const api = getApi();
      const [{ connections, groups, tagNames }, statuses, history, snippets, settings, agentConfig, mcpStatus] =
        await Promise.all([
          api.connections.list(),
          api.connections.getStatuses(),
          api.workspace.getHistory(),
          api.workspace.getSnippets(),
          api.workspace.getSettings(),
          api.agent.getConfig(),
          api.mcp.getStatus().catch(() => null),
        ]);

      const toolManifests = await api.tools.list().catch((err) => {
        get().pushToast({ level: 'error', title: '加载本地工具失败', detail: formatError(err) });
        return [];
      });
      applyTheme(settings.theme);
      const localTools=toolManifests.map(t=>localizedTool(t,settings.pluginLocale??defaultPluginLocale));
      set({
        ready: true,
        electronMode: true,
        toolManifests,localTools,
        plugins:pluginCatalog(localTools),
        sidebarVisible: connections.length > 0,
        connections,
        groups,
        tagNames,
        statuses,
        history,
        snippets,
        settings,
        agentConfig,
        mcpStatus,
      });

      // Hydrate schema trees for any sessions already active in main process
      const activeIds = Object.values(statuses)
        .filter((st) => st.status === 'connected')
        .map((st) => st.connectionId);
      if (activeIds.length > 0) {
        await Promise.all(activeIds.map((id) => get().refreshSchema(id,true,'automatic')));
      }
    } catch (err) {
      set({ ready: true });
      get().pushToast({
        level: 'error',
        title: '初始化工作区失败',
        detail: formatError(err),
      });
    }
  },

  setSidebarTab: (tab) => set({ sidebarTab: tab, sidebarVisible: true, page: 'workbench', agentPanelOpen: false }),
  toggleSidebar: () => set((s) => ({ sidebarVisible: !s.sidebarVisible })),
  openConnectionModal: (conn = null, tool, draft) => {
    if (conn) {
      if (enabledConnectors(get().plugins).some(p => p.driver === conn.type)) {
        set({ connectionModalOpen:true, editingConnection:conn, panelDraft:draft, requestedConnector:null,
          connectionTool:tool && {id:tool.id, version:tool.version} });
        return;
      }
    } else {
      const first = enabledConnectors(get().plugins)[0];
      if (first) return get().newConnection(first.id);
      const protocol = get().plugins.find(p => p.kind === 'protocol' && p.available);
      if (protocol) return get().openProtocol(protocol.id);
      if (!get().plugins.some(offersConnection)) {
        return get().navigate('extensions');
      }
    }
    get().navigate('extensions');
    get().pushToast({level:'warning',title:'请先点击「导入本地插件」安装连接器，或启用已安装的连接器。'});
  },
  closeConnectionModal: () => {
    const draft=get().panelDraft;
    set({connectionModalOpen:false,editingConnection:null,panelDraft:undefined,requestedConnector:null,connectionTool:undefined});
    if(draft)void getApi().plugins.answerPanelEdit(draft.request,{op:'closed'}).catch(()=>{});
  },
  setCommandPaletteOpen: (open) => set({ commandPaletteOpen: open }),
  toggleAgentPanel: (force) =>
    set((s) => ({ agentPanelOpen: force !== undefined ? force : !s.agentPanelOpen })),
  setAgentModalOpen: (open, initialTab) =>
    set((s) => ({
      agentModalOpen: open,
      agentModalTab: initialTab ?? s.agentModalTab,
    })),
  openAgentWithPrompt: (text, context, autoSend = false) => {
    const current = get().connections.find(c => c.id === context?.connectionId);
    const pinned = current ? { ...context, connectionRevision:current.updatedAt } : context;
    set({ agentPanelOpen: true, agentPendingPrompt: { text, context:pinned, autoSend } });
  },
  openBinlogAnalysis: input => {
    const { localTools, connections, pushToast, plugins } = get();
    const { connectionId, toolId, file, position, endPosition } = input;
    const connection = connections.find(c => c.id === connectionId && c.type === 'mysql');
    const tool = localTools.find(t => t.id === toolId);
    if (!connection || !tool || !plugins.find(p => p.id === toolId)?.available) {
      pushToast({level:'warning',title:'日志来源已变更，请重新读取。'});
      return;
    }
    try {
      const binlog = { ...binlogStats(input), connectionId, toolId, file, position, endPosition,
        connectionRevision:connection.updatedAt, toolRevision:toolRevision(tool) };
      set({agentPanelOpen:true,agentPendingPrompt:{text:analysisQuestion,binlog}});
    } catch {
      pushToast({level:'warning',title:'事件统计无效，请重新读取日志。'});
    }
  },
  consumeAgentPendingPrompt: () => set({ agentPendingPrompt: null }),
  loadAgentConfig: async () => {
    const cfg = await getApi().agent.getConfig();
    set({ agentConfig: cfg });
  },
  refreshMcpStatus: async () => {
    if (!isElectronAvailable()) return null;
    try {
      const status = await getApi().mcp.getStatus();
      set({ mcpStatus: status });
      return status;
    } catch {
      return null;
    }
  },
  saveAgentConfig: async (patch) => {
    const cfg = await getApi().agent.saveConfig(patch);
    set({ agentConfig: cfg });
    return cfg;
  },
  saveAgentProfile: async (profile) => {
    const cfg = await getApi().agent.saveProfile(profile);
    set({ agentConfig: cfg });
    return cfg;
  },
  deleteAgentProfile: async (profileId) => {
    const cfg = await getApi().agent.deleteProfile(profileId);
    set({ agentConfig: cfg });
    return cfg;
  },
  selectConnection: (id) => set({ selectedConnectionId: id }),

  saveConnection: async (config, groupName) => {
    if (get().tabs.some(t=>t.connectionId === config.id && t.transactionOpen)) {
      throw Error('连接上仍有手动事务，请先提交或回滚。');
    }
    const pending = pendingGrid(get(), config.id);
    if (pending) throw new Error(`请先提交或放弃「${pending.title}」的表格变更。`);
    const api = getApi();
    const saved = await api.connections.save(config, groupName,get().panelDraft?.request);
    if (get().statuses[saved.id]) get().forgetConnectionSession(saved.id);
    const catalog = await api.connections.list();
    set(s => ({ ...catalog, sidebarVisible: s.sidebarVisible || !s.connections.length }));
    return saved;
  },

  duplicateConnection: async (conn) => {
    try {
      const api = getApi().connections;
      const copy = await api.duplicate(conn.id);
      set(await api.list());
      get().pushToast({ level: 'success', title: `已复制连接「${copy.name}」` });
    } catch (error) {
      get().pushToast({ level: 'error', title: '复制连接失败', detail: formatError(error) });
    }
  },

  deleteConnection: async (id) => {
    if (protectConnection(get(), id)) return;
    const script = get().tabs.find(t => t.connectionId === id && t.kind === 'sql-query' && t.dirty);
    if (script) {
      get().setActiveTab(script.id);
      get().pushToast({level:'warning',title:'删除连接前请先保存或关闭已修改的脚本。'});
      return;
    }
    const api = getApi();
    try { await api.connections.delete(id); }
    catch (error) {
      get().pushToast({level:'error',title:'无法删除连接',detail:formatError(error)});
      return;
    }
    set((s) => {
      const nextStatuses = { ...s.statuses };
      const sqlTrees={...s.sqlTrees};
      delete sqlTrees[id];
      catalogReads.delete(id);
      delete nextStatuses[id];
      // A new edit may have started while deletion was in flight.
      const remainingTabs = s.tabs.filter(t => t.connectionId !== id || pendingSqlDraft(t));
      const nextActive =
        s.activeTabId && remainingTabs.some((t) => t.id === s.activeTabId)
          ? s.activeTabId
          : remainingTabs[remainingTabs.length - 1]?.id ?? null;
      return {
        connections: s.connections.filter((c) => c.id !== id),
        statuses: nextStatuses, sqlTrees, tableStructures:withoutStructures(s,id),
        loadingSchemas:{...s.loadingSchemas,[id]:false},
        tabs: remainingTabs,
        activeTabId: nextActive,
        selectedConnectionId: s.selectedConnectionId === id ? null : s.selectedConnectionId,
      };
    });
    get().pushToast({ level: 'info', title: '已删除连接配置' });
  },

  exportConnections: async () => {
    try {
      const res = await getApi().connections.exportConfigs();
      if (res.canceled) return;
      if (res.success) {
        get().pushToast({
          level: 'success',
          title: `已导出 ${res.count ?? 0} 条连接配置（已脱敏）`,
          detail: res.filePath,
        });
      } else {
        get().pushToast({ level: 'error', title: '导出连接配置失败', detail: res.error });
      }
    } catch (err) {
      get().pushToast({ level: 'error', title: '导出连接配置失败', detail: formatError(err) });
    }
  },

  importConnections: () => set({ connectionImportOpen: true }),
  importConnectionBackup: async () => {
    try {
      const res = await getApi().connections.importConfigs();
      if (res.canceled) return;
      if (res.success) {
        const catalog = await getApi().connections.list();
        set(s => ({ ...catalog, sidebarVisible: s.sidebarVisible || (!s.connections.length && !!catalog.connections.length) }));
        get().pushToast({
          level: 'success',
          title: `成功导入 ${res.importedCount ?? 0} 条连接配置`,
        });
      } else {
        get().pushToast({ level: 'error', title: '导入连接配置失败', detail: res.error });
      }
    } catch (err) {
      get().pushToast({ level: 'error', title: '导入连接配置失败', detail: formatError(err) });
    }
  },

  saveGroup: async (group) => {
    const api = getApi();
    const saved = await api.connections.saveGroup(group);
    set(await api.connections.list());
    return saved;
  },

  deleteGroup: async (id) => {
    const api = getApi();
    await api.connections.deleteGroup(id);
    set(await api.connections.list());
  },

  connect: async (id) => {
    const api = getApi();
    const conn = get().connections.find((c) => c.id === id);
    if (!conn) return false;
    const plugin = connectorFor(get().plugins,conn);
    if (!plugin?.available) {
      get().pushToast({level:'warning',title:plugin?.reason || '缺少原连接器，请在扩展中心恢复。'});
      return false;
    }

    if (get().statuses[id]?.status === 'connecting') return false;
    const pending: ActiveConnectionState = { connectionId:id, status:'connecting' };
    set((s) => ({
      selectedConnectionId: id,
      statuses: { ...s.statuses, [id]: pending },
    }));

    try {
      const state = await api.connections.connect(id);
      if (get().statuses[id] !== pending) return false;
      if (state.status === 'disconnected') {
        get().forgetConnectionSession(id);
        return false;
      }
      set((s) => ({
        statuses: { ...s.statuses, [id]: state },
      }));

      if (state.status === 'connected') {
        get().pushToast({
          level: 'success',
          title: `已连接 ${conn.name}`,
          detail: `${state.serverVersion || conn.type} · ${state.latencyMs ?? 0} ms`,
        });
        const files=defaultFiles(conn,get().plugins);
        if(files){
          get().openTab(fileTab(conn,files));
          return true;
        }
        await get().refreshSchema(id,true,'automatic');
        return true;
      } else {
        get().pushToast({
          level: 'error',
          title: `连接 ${conn.name} 失败`,
          detail: state.error,
        });
        return false;
      }
    } catch (err) {
      if (get().statuses[id] !== pending) return false;
      const msg = formatError(err);
      set((s) => ({
        statuses: {
          ...s.statuses,
          [id]: { connectionId: id, status: 'error', error: msg },
        },
      }));
      get().pushToast({ level: 'error', title: `连接 ${conn.name} 失败`, detail: msg });
      return false;
    }
  },

  disconnect: async (id) => {
    if (protectConnection(get(), id)) return;
    const api = getApi();
    const previous = get().statuses[id];
    await api.connections.disconnect(id);
    if (get().statuses[id] !== previous) return;
    get().forgetConnectionSession(id);
    get().pushToast({ level: 'info', title: '连接已断开' });
  },

  forgetConnectionSession: (id) => {
    catalogReads.delete(id);
    set((s) => {
      const nextStatuses = { ...s.statuses };
      delete nextStatuses[id];
      const nextSql = { ...s.sqlTrees };
      delete nextSql[id];
      const nextMongo = { ...s.mongoTrees };
      delete nextMongo[id];
      const nextRedis = { ...s.redisTrees };
      delete nextRedis[id];
      const nextEs = { ...s.esTrees };
      delete nextEs[id];
      return {
        statuses: nextStatuses,
        sqlTrees: nextSql,
        loadingSchemas:{...s.loadingSchemas,[id]:false},
        tableStructures: withoutStructures(s,id),
        mongoTrees: nextMongo,
        redisTrees: nextRedis,
        esTrees: nextEs,
      };
    });
  },

  refreshSchema: async (id, invalidateStructures=true,origin='manual') => {
    if (!dataAvailable) return;
    const conn = get().connections.find((c) => c.id === id);
    if (!conn) return;
    const api = getApi();
    const session = get().statuses[id];
    if (conn.deferCatalog && origin==='automatic' && !invalidateStructures) return;
    const ticket=Symbol();
    catalogReads.set(id,ticket);
    const isCurrent = () => session === get().statuses[id] && catalogReads.get(id)===ticket;
    const skip=!!conn.deferCatalog && origin==='automatic';
    set((s) => {
      const invalidated=isSqlDb(conn.type) && invalidateStructures;
      const sqlTrees=invalidated ? {...s.sqlTrees} : s.sqlTrees;
      if (invalidated) delete sqlTrees[id];
      return {sqlTrees,tableStructures:invalidated ? withoutStructures(s,id) : s.tableStructures,
        loadingSchemas:{...s.loadingSchemas,[id]:!skip}};
    });
    if (skip) {catalogReads.delete(id);return;}
    try {
      if (isSqlDb(conn.type)) {
        const tree = await api.sql.getSchemaTree(id);
        if (!isCurrent()) return;
        set((s) => ({ sqlTrees: { ...s.sqlTrees, [id]: tree } }));
      } else if (conn.type === 'mongodb') {
        const dbs = await api.mongo.getDatabases(id);
        if (!isCurrent()) return;
        set((s) => ({ mongoTrees: { ...s.mongoTrees, [id]: dbs } }));
      } else if (conn.type === 'redis') {
        const dbs = await api.redis.getDatabases(id);
        if (!isCurrent()) return;
        set((s) => ({ redisTrees: { ...s.redisTrees, [id]: dbs } }));
      } else if (conn.type === 'elasticsearch') {
        const indices = await api.es.getIndices(id);
        if (!isCurrent()) return;
        set((s) => ({ esTrees: { ...s.esTrees, [id]: indices } }));
      }
    } catch (err) {
      if (!isCurrent()) return;
      get().pushToast({
        level: 'error',
        title: `刷新对象树失败 (${conn.name})`,
        detail: formatError(err),
      });
    } finally {
      if (catalogReads.get(id)===ticket) {
        catalogReads.delete(id);
        set((s) => ({ loadingSchemas: { ...s.loadingSchemas, [id]: false } }));
      }
    }
  },

  loadTableStructure: async (connectionId, database, table, schema, force = false) => {
    const key = structureCacheKey(connectionId, database, table, schema);
    if (!force && get().tableStructures[key]) {
      return get().tableStructures[key];
    }
    const tree = get().sqlTrees[connectionId];
    const session = get().statuses[connectionId];
    const ticket=Symbol();
    columnReads.set(key,ticket);
    const current=()=>columnReads.get(key)===ticket && get().sqlTrees[connectionId]===tree &&
      get().statuses[connectionId]===session;
    if (force && get().tableStructures[key]) set(s=>{
      const tableStructures={...s.tableStructures};
      delete tableStructures[key];
      return {tableStructures};
    });
    try {
      const structure = await getApi().sql.getTableStructure(connectionId, database, table, schema);
      if (!current()) return null;
      if (structure.database!==database || structure.schema!==schema || structure.table!==table ||
          !structure.columns?.length || new Set(structure.columns.map(c=>c.name)).size!==structure.columns.length)
        throw Error('对象范围或字段与请求不符，请重新读取。');
      set((s) => ({
        tableStructures: { ...s.tableStructures, [key]: structure },
      }));
      return structure;
    } catch (err) {
      if (!current()) return null;
      get().pushToast({
        level: 'error',
        title: `读取表结构失败 (${table})`,
        detail: formatError(err),
      });
      return null;
    } finally {
      if (columnReads.get(key)===ticket) columnReads.delete(key);
    }
  },

  openTab: (tabInput, dedupe = true) => {
    const state = get();
    if (dedupe) {
      const existing = state.tabs.find(
        (t) =>
          t.kind !== 'plugin' && t.kind === tabInput.kind &&
          t.toolId === tabInput.toolId &&
          t.providerId === tabInput.providerId &&
          t.connectionId === tabInput.connectionId &&
          t.database === tabInput.database &&
          t.schema === tabInput.schema &&
          t.table === tabInput.table &&
          t.collection === tabInput.collection &&
          t.esIndex === tabInput.esIndex &&
          t.redisDb === tabInput.redisDb
      );
      if (existing) {
        set({ page: 'workbench', agentPanelOpen: false, activeTabId: existing.id, selectedConnectionId: existing.connectionId??null });
        return existing.id;
      }
    }
    const id = uuidv4();
    const newTab: WorkspaceTab = { ...tabInput, id };
    set((s) => ({
      page: 'workbench', agentPanelOpen: false,
      tabs: [...s.tabs, newTab],
      activeTabId: id,
      selectedConnectionId: newTab.connectionId,
    }));
    return id;
  },

  requestGridClose: (id, target) => {
    const tab = get().tabs.find(t => t.id === id && pendingSqlDraft(t));
    if (!tab || tab.kind==='plugin' || tab.kind==='standalone-files') return;
    set({ page: 'workbench', agentPanelOpen: false, activeTabId: id, selectedConnectionId: tab.connectionId,
      gridCloseRequest: { id, target } });
  },

  cancelGridClose: () => set({ gridCloseRequest: undefined }),

  closeTab: (id) => {
    if (get().tabs.some(t=>t.id === id && t.transactionOpen)) {
      get().setActiveTab(id);
      get().pushToast({level:'warning', title:'关闭前请先提交或回滚手动事务。'});
      return;
    }
    if (get().tabs.some(t => t.id === id && pendingSqlDraft(t))) {
      get().requestGridClose(id, 'tab');
      return;
    }
    set((s) => {
      const idx = s.tabs.findIndex((t) => t.id === id);
      if (idx < 0) return s;
      const nextTabs = s.tabs.filter((t) => t.id !== id);
      let nextActive = s.activeTabId;
      if (s.activeTabId === id) {
        const neighbor = nextTabs[Math.min(idx, nextTabs.length - 1)];
        nextActive = neighbor?.id ?? null;
      }
      return { tabs: nextTabs, activeTabId: nextActive };
    });
  },

  closeOtherTabs: (id) => {
    const tx = get().tabs.find(t=>t.id !== id && t.transactionOpen);
    if (tx) {
      get().setActiveTab(tx.id);
      get().pushToast({level:'warning', title:'请先提交或回滚手动事务。'});
      return;
    }
    const dirty = get().tabs.find(t => t.id !== id && pendingSqlDraft(t));
    if (dirty) {
      get().setActiveTab(dirty.id);
      get().pushToast({ level: 'warning', title: dirty.kind === 'sql-query'
        ? `请先保存或关闭「${dirty.title}」的脚本。` : `请先提交或放弃「${dirty.title}」的表格变更。` });
      return;
    }
    set((s) => ({
      tabs: s.tabs.filter((t) => t.id === id),
      activeTabId: id,
    }));
  },

  setActiveTab: (id) => {
    const tab = get().tabs.find((t) => t.id === id);
    set({
      activeTabId: id,
      ...(tab ? { selectedConnectionId: tab.connectionId??null } : {}),
    });
  },

  updateTab: (id, patch) => {
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === id && t.kind!=='plugin' && t.kind!=='standalone-files' ? { ...t, ...patch } : t)),
    }));
  },

  recordHistory: async (entry) => {
    try {
      const saved = await getApi().workspace.addHistory(entry);
      set((s) => ({ history: [saved, ...s.history].slice(0, 300) }));
    } catch {
      // non-fatal
    }
  },

  clearHistory: async () => {
    await getApi().workspace.clearHistory();
    set({ history: [] });
    get().pushToast({ level: 'info', title: '查询历史已清空' });
  },

  saveSnippet: async (snippet) => {
    const saved = await getApi().workspace.saveSnippet(snippet);
    set((s) => {
      const exists = s.snippets.some((x) => x.id === saved.id);
      return {
        snippets: exists
          ? s.snippets.map((x) => (x.id === saved.id ? saved : x))
          : [saved, ...s.snippets],
      };
    });
    get().pushToast({ level: 'success', title: `已收藏查询「${saved.title}」` });
  },

  deleteSnippet: async (id) => {
    await getApi().workspace.deleteSnippet(id);
    set((s) => ({ snippets: s.snippets.filter((x) => x.id !== id) }));
    get().pushToast({ level: 'info', title: '已删除收藏查询' });
  },

  toggleTheme: async () => {
    const nextTheme = get().settings.theme === 'dark' ? 'light' : 'dark';
    applyTheme(nextTheme);
    set((s) => ({ settings: { ...s.settings, theme: nextTheme } }));
    if (isElectronAvailable()) {
      await getApi().workspace.saveSettings({ theme: nextTheme });
    }
  },

  updateSettings: async (patch) => {
    const merged = { ...get().settings, ...patch };
    if (patch.theme) applyTheme(patch.theme);
    set({ settings: merged });
    if (isElectronAvailable()) {
      await getApi().workspace.saveSettings(patch);
    }
  },

  pushToast: (toast) => {
    const id = uuidv4();
    set((s) => ({ toasts: [...s.toasts.slice(-4), { ...toast, id }] }));
    setTimeout(() => {
      get().dismissToast(id);
    }, 4200);
  },

  dismissToast: (id) => {
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
  },
}));

function applyTheme(theme: 'dark' | 'light') {
  document.documentElement.dataset.cbTheme = theme;
}

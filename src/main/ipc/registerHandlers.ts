import fs from 'node:fs';
import os from 'node:os';
import { lanAddresses } from '../drivers/sshForward';
import { forwardIssue } from '../../shared/utils/sshForward';
import { BrowserWindow, dialog } from 'electron';
import type { WorkspaceAccess } from '../security/access';
import type { AgentConfig, AgentReadScope, AgentRunRequest, McpBridgeSettings, McpClientChange, ModelProfile, SystemEnvInfo } from '../../shared/types/agent';
import type { ConnectionConfig, ConnectionGroup } from '../../shared/types/connection';
import type { AppSettings, HistoryEntry, SavedSnippet } from '../../shared/types/workspace';
import type { AgentStore } from '../agent/agentStore';
import { testModelProfile } from '../agent/llmClient';
import type { AgentOrchestrator } from '../agent/orchestrator';
import { ConnectionRegistry } from '../drivers/registry';
import type { NetworkRef } from '../../shared/types/connection';
import type { NetworkDraft, NetworkProbe } from '../../shared/types/network';
import type { PanelEvents } from '../plugins/panelEvents';
import type { PluginSnapshots } from '../plugins/pluginSnapshots';
import { isProduction } from '../../shared/utils/production';
import { requireDriverValues } from '../../shared/utils/driverFields';
import { registerDriverActionHandlers } from './driverActionHandlers';
import { registerVirtualFiles } from './virtualFiles';
import { registerConnectionQuestions } from './connectionQuestions';
import type { LocalBridgeServer } from '../mcp/localBridgeServer';
import { registerWorkspaceSync } from './workspaceSync';
import { exportConnections } from '../storage/exportConnection';
import { AppStore } from '../storage/appStore';
import { registerDataHandlers } from '@workbench/backend';

export interface HostContext {
  events:PanelEvents;
  snapshots: PluginSnapshots;
  onPrivacyChanged: () => void;
  access: WorkspaceAccess;
  getMainWindow: () => BrowserWindow | null;
  store: AppStore;
  registry: ConnectionRegistry;
  agentStore: AgentStore;
  orchestrator: AgentOrchestrator;
  mcpBridge: LocalBridgeServer;
  onPanelSettingsChanged: (settings: AppSettings) => void;
  checkPanelDraft: (request:string,id:string)=>void;
}

export function registerIpcHandlers(params:HostContext): void {
  const { getMainWindow, store, registry, agentStore, orchestrator, mcpBridge } = params;

  const { handle } = params.access;
  const onConnected=registerDataHandlers(params);

  handle(
    'window:pickFile',
    async (
      _e,
      options: {
        title?: string;
        filters?: Array<{ name: string; extensions: string[] }>;
        mode?: 'open' | 'save' | 'directory';
        defaultPath?: string;
      }
    ) => {
      const win = getMainWindow();
      if (options.mode === 'save') {
        const res = win
          ? await dialog.showSaveDialog(win, {
              title: options.title || '选择保存位置',
              defaultPath: options.defaultPath,
              filters: options.filters,
            })
          : await dialog.showSaveDialog({
              title: options.title || '选择保存位置',
              defaultPath: options.defaultPath,
              filters: options.filters,
            });
        return res.canceled ? null : res.filePath ?? null;
      }

      const props: Array<'openFile' | 'openDirectory' | 'createDirectory'> =
        options.mode === 'directory' ? ['openDirectory', 'createDirectory'] : ['openFile'];

      const res = win
        ? await dialog.showOpenDialog(win, {
            title: options.title || (options.mode === 'directory' ? '选择目录' : '选择文件'),
            defaultPath: options.defaultPath,
            properties: props,
            filters: options.mode === 'directory' ? undefined : options.filters,
          })
        : await dialog.showOpenDialog({
            title: options.title || (options.mode === 'directory' ? '选择目录' : '选择文件'),
            defaultPath: options.defaultPath,
            properties: props,
            filters: options.mode === 'directory' ? undefined : options.filters,
          });
      return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0];
    }
  );

  handle('window:feedback',async(event,content:string)=>{
    const win=getMainWindow();
    if(!win || event.sender!==win.webContents || typeof content!=='string' || content.length>1500)throw Error('无效的反馈内容');
    const {canceled,filePath}=await dialog.showSaveDialog(win,{
      title:'仅保存到本机',defaultPath:'ConnBase-反馈.txt',filters:[{name:'文本文件',extensions:['txt']}]
    });
    if(canceled || !filePath)return false;
    if(!filePath.toLowerCase().endsWith('.txt')) throw Error('请选择文本文件');
    await fs.promises.writeFile(filePath,content,'utf8');
    return true;
  });

  handle('window:getSystemEnv', (): SystemEnvInfo => {
    let osPretty = `${os.type()} ${os.release()}`;
    let isXinchuang = false;
    if (process.platform === 'linux') {
      try {
        const osRel = fs.readFileSync('/etc/os-release', 'utf8');
        const m = osRel.match(/^PRETTY_NAME="?([^"\n]+)"?/m);
        if (m) osPretty = m[1];
        if (/kylin|uos|uniontech|openeuler|deepin|neokylin|anolis/i.test(osRel)) {
          isXinchuang = true;
        }
      } catch {
        // ignore
      }
    }
    const encBackend = params.access.vault.status().backend;
    return {
      platform: process.platform,
      arch: process.arch,
      osRelease: osPretty,
      isXinchuangLinux: isXinchuang,
      encryptionBackend: encBackend,
      nodeVersion: process.versions.node,
      electronVersion: process.versions.electron || '',
    };
  });

  // ─── Connections & Groups ────────────────────────────────────
  registry.network=store;
  handle('conn:lanAddresses',()=>lanAddresses());
  handle('conn:networkProfiles',()=>store.listNetworkProfiles());
  handle('conn:saveNetworkProfile',(_event,draft:NetworkDraft)=>{
    if(draft?.replace)registry.requireNetworkIdle(draft.replace.id);
    return store.saveNetworkProfile(draft);
  });
  handle('conn:deleteNetworkProfile',(_event,ref:NetworkRef)=>{
    registry.requireNetworkIdle(ref.id);
    store.deleteNetworkProfile(ref);
  });
  const networkTests=new Map<number,{id:string;controller:AbortController}>();
  handle('conn:probeNetwork',async(event,id:string,request:NetworkProbe)=>{
    const {sender}=event;
    const key=sender.id;
    if(!id || typeof id!=='string' || id.length>80 || networkTests.has(key))throw Error('请等待上次网络测试结束。');
    const controller=new AbortController();
    const stop=()=>controller.abort();
    networkTests.set(key,{id,controller});
    sender.once('destroyed',stop);
    sender.once('did-start-navigation',stop);
    try{
      return await registry.probeNetwork(request,controller);
    }finally{
      sender.removeListener('destroyed',stop);
      sender.removeListener('did-start-navigation',stop);
      networkTests.delete(key);
    }
  });
  handle('conn:cancelNetwork',({sender},id:string)=>{
    const test=networkTests.get(sender.id);
    if(test?.id===id)test?.controller.abort();
  });

  handle('conn:list', () => ({
    connections: store.getConnections(),
    groups: store.getGroups(),
    tagNames: store.getTagNames(),
  }));

  handle('conn:save', async (_e, config: ConnectionConfig, groupName?: string, draftId?:string) => {
    if(draftId!==undefined)params.checkPanelDraft(draftId,config.id);
    // A changed endpoint must never inherit the old authenticated session.
    const fields=registry.plugins.formFields(config);
    if(config.sshForward){
      const issue=forwardIssue(config,registry.plugins.connector(config).profile.transport==='file');
      if(issue)throw Error(issue);
    }
    if (config.id) registry.requireTunnelSourceIdle(config.id);
    const saved = store.saveConnection(config, groupName, fields);
    if (config.id) await registry.invalidateTunnelSource(config.id);
    return saved;
  });

  handle('conn:duplicate', (_e, id: string) => store.duplicateConnection(id));

  handle('conn:delete', async (_e, id: string) => {
    store.deleteConnection(id);
    await registry.invalidateTunnelSource(id);
  });

  handle('conn:saveGroup', (_e, group: ConnectionGroup) => {
    return store.saveGroup(group);
  });

  handle('conn:deleteGroup', (_e, id: string) => {
    store.deleteGroup(id);
  });

  registry.onTunnelLost=(id,connectedAt)=>{
    const win=getMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send('conn:tunnelLost',id,connectedAt);
  };
  registerDriverActionHandlers(params.access,registry,store);
  registerVirtualFiles(params.access,registry,store);
  const desktopInput=registerConnectionQuestions(params.access);
  handle('conn:cancelTest', (event,requestId:string)=>{
    if(typeof requestId==='string' && requestId) registry.cancelTest(event.sender.id+'/'+requestId);
  });
  handle('conn:test', async (event, config: ConnectionConfig, requestId?:string,draftId?:string) => {
    if(draftId!==undefined)params.checkPanelDraft(draftId,config.id);
    requireDriverValues(registry.plugins.formFields(config),config);
    const prior = store.getConnectionById(config.id);
    await params.access.confirm(config, isProduction(config) || isProduction(prior), true);
    if (prior?.updatedAt !== store.getConnectionById(config.id)?.updatedAt) throw new Error('原连接已变化，请重新测试。');
    const resolved = store.resolveConnection(config);
    const input=desktopInput(event);
    if(!requestId) return registry.testConnection(resolved,{input});
    const sender=event.sender;
    const id=sender.id+'/'+requestId;
    const stop=()=>registry.cancelTest(id);
    sender.once('destroyed',stop);
    try {
      return await registry.testConnection(resolved, {requestId:id,input, report:step=>{
        if(!sender.isDestroyed()) sender.send('conn:progress',requestId,step);
      }});
    } finally {sender.removeListener('destroyed',stop);}
  });

  handle('conn:connect', async (event, id: string) => {
    const config = store.getConnectionById(id);
    if (!config) {
      throw new Error('Connection configuration not found.');
    }
    await params.access.confirm(config, isProduction(config), false);
    if (store.getConnectionById(id)?.updatedAt !== config.updatedAt) throw new Error('连接已变化，请重新连接。');
    const revision = store.connectionRevision(id);
    const epoch=params.access.epoch;
    const state = await registry.connect(store.resolveConnection(config),desktopInput(event),async(lan,port,signal)=>{
      const owner=getMainWindow();
      const valid=()=>{
        params.access.requireOpen(epoch);
        return !!owner&&!owner.isDestroyed()&&owner===getMainWindow()&&event.sender===owner.webContents&&
          store.connectionRevision(id)===revision&&store.getConnectionById(id)?.updatedAt===config.updatedAt;
      };
      if(!owner||!valid())return false;
      const safe=(s:string)=>s.replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g,'�');
      const result=await dialog.showMessageBox(owner,{
        signal,type:'warning',title:'确认局域网转发',message:'允许 '+lan.peer+' 使用本次 SSH 隧道？',
        detail:['本机监听 '+lan.address+':'+port,
          '转发目标 '+safe(config.host)+':'+config.port+' · '+config.env.toUpperCase(),
          '跳板机 '+safe(config.ssh.host)+':'+config.ssh.port,
          '仅按来源 IP 限制设备，请核对可信网络。对方需自行登录数据库，工作台的只读限制不适用于外部工具。',
          '本机到对方的链路不经过 SSH，请在对方客户端校验数据库 TLS。断开此连接或锁定工作台即停止转发。'].join('\n'),
        buttons:['取消连接','仅本次允许'],defaultId:0,cancelId:0,noLink:true,
      });
      return result.response===1&&valid();
    });
    if (state.status === 'connected') onConnected?.(id,revision);
    return state;
  });

  handle('conn:disconnect', async (_e, id: string) => {
    await registry.disconnect(id);
  });

  handle('conn:getStatuses', () => {
    return registry.getStatuses();
  });

  handle('conn:exportConfigs', async () => {
    try {
      const win = getMainWindow();
      const opts = {
        title: '导出连接配置（已脱敏，不含明文密码）',
        defaultPath: 'connbase-connections.json',
        filters: [{ name: 'JSON Files', extensions: ['json'] }],
      };
      const res = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
      if (res.canceled || !res.filePath) return { success: false, canceled: true };

      const payload = exportConnections(store.getConnections(), store.getGroups());
      fs.writeFileSync(res.filePath, JSON.stringify(payload, null, 2), 'utf8');
      return { success: true, filePath: res.filePath, count: payload.connections.length };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  handle('conn:importConfigs', async () => {
    try {
      const win = getMainWindow();
      const opts = {
        title: '导入连接配置 JSON',
        properties: ['openFile' as const],
        filters: [{ name: 'JSON Files', extensions: ['json'] }],
      };
      const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
      if (res.canceled || res.filePaths.length === 0) return { success: false, canceled: true };

      const raw = fs.readFileSync(res.filePaths[0], 'utf8');
      return { success: true, importedCount: store.importConnections(raw) };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // ─── Workspace (History / Snippets / Settings) ───────────────
  handle('workspace:getHistory', () => store.getHistory());
  handle('workspace:addHistory', (_e, entry: Omit<HistoryEntry, 'id' | 'executedAt'>) =>
    store.addHistory(entry)
  );
  handle('workspace:clearHistory', () => store.clearHistory());

  registerWorkspaceSync(store,params.access,()=>params.onPanelSettingsChanged(store.getSettings()));

  handle('workspace:getSnippets', () => store.getSnippets());
  handle('workspace:saveSnippet', (_e, snippet: SavedSnippet) =>
    store.saveSnippet(snippet)
  );
  handle('workspace:deleteSnippet', (_e, id: string) => store.deleteSnippet(id));

  handle('workspace:getSettings', () => store.getSettings());
  handle('workspace:saveSettings', (_e, settings: Partial<AppSettings>) => {
    if ('theme' in settings && settings.theme !== 'light' && settings.theme !== 'dark') {
      throw new Error('请选择浅色或深色主题。');
    }
    const saved = store.saveSettings(settings);
    if ('theme' in settings || 'pluginLocale' in settings || 'fontSize' in settings) params.onPanelSettingsChanged(saved);
    return saved;
  });

  // ─── AI Agent & Model Hub Handlers ───────────────────────────
  handle('agent:getConfig', () => agentStore.publicConfig());
  handle('agent:saveConfig', (_e, patch: Partial<AgentConfig>) => {
    if(Object.hasOwn(patch,'mcpBridge'))throw Error('请在 MCP 与 CLI 接入中单独管理客户端和令牌');
    const previous = agentStore.getConfig().schemaOnlyPrivacy;
    agentStore.saveConfig(patch);
    if ('schemaOnlyPrivacy' in patch && previous !== patch.schemaOnlyPrivacy) {
      params.onPrivacyChanged();
      params.snapshots.revoke();
      params.snapshots.sources.clear();
      params.snapshots.tasks.clear();
    }
    return agentStore.publicConfig();
  });
  handle('agent:saveProfile', (_e, profile: ModelProfile) => {
    agentStore.saveProfile(profile);
    return agentStore.publicConfig();
  });
  handle('agent:deleteProfile', (_e, profileId: string) => {
    agentStore.deleteProfile(profileId);
    return agentStore.publicConfig();
  });

  handle('agent:testProfile', async (_e, profile: ModelProfile) => {
    const cfg = agentStore.getConfig();
    return testModelProfile(agentStore.resolveProfile(profile), cfg.offlineMode);
  });

  handle('agent:authorizeTargets', (_e, scope: AgentReadScope) => orchestrator.authorizeTargets(scope));
  handle('agent:releaseTargets', (_e, grant: string) => orchestrator.releaseTargets(grant));
  handle('agent:run', async (_e, req: AgentRunRequest) => {
    const revision = params.access.epoch;
    const report=params.events.agent();
    void orchestrator.run(req, (ev) => {
      if (revision !== params.access.epoch) return;
      report(ev);
      const win = getMainWindow();
      if (win && !win.isDestroyed()) {
        win.webContents.send('agent:stream', ev);
      }
    }).catch(() => {
      const win = getMainWindow();
      if (win && !win.isDestroyed() && revision === params.access.epoch) {
        report({type:'error'});
        win.webContents.send('agent:stream', { runId: req.runId, type: 'error', message: '无法读取模型配置或启动请求。' });
      }
    });
  });

  handle('agent:abort', (_e, runId: string) => {
    orchestrator.abort(runId);
  });

  handle(
    'agent:resolveApproval',
    (_e, approvalId: string, approved: boolean, editedArgs?: Record<string, unknown>) => {
      orchestrator.resolveApproval(approvalId, approved, editedArgs);
    }
  );

  handle('agent:getAuditLogs', () => agentStore.getAuditLogs());
  handle('agent:clearAuditLogs', () => agentStore.clearAuditLogs());

  // ─── Local MCP & CLI Bridge Handlers ─────────────────────────
  handle('mcp:getStatus', () => mcpBridge.getStatus());

  handle('mcp:changeClient',(_e,change:McpClientChange)=>mcpBridge.changeClient(change));
  handle('mcp:updateConfig', async (_e, patch: Partial<McpBridgeSettings>) => {
    if(!patch || typeof patch!=='object' || Array.isArray(patch) ||
      Object.keys(patch).some(k=>!['port','enabled','excludeProd','allowedConnectionIds'].includes(k)))throw Error('桥接设置无效');
    const cur = agentStore.getConfig().mcpBridge;
    agentStore.saveConfig({ mcpBridge: { ...cur, ...patch } });
    return mcpBridge.syncWithConfig();
  });

  handle('mcp:regenerateCliToken', async () => {
    agentStore.regenerateCliToken();
    return mcpBridge.syncWithConfig();
  });
}

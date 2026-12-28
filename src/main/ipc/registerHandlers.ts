import fs from 'node:fs';
import os from 'node:os';
import { BrowserWindow, dialog } from 'electron';
import type { WorkspaceAccess } from '../security/access';
import type {
  AgentConfig,
  AgentRunRequest,
  McpBridgeConfig,
  ModelProfile,
  SystemEnvInfo,
} from '../../shared/types/agent';
import type { ConnectionConfig, ConnectionGroup } from '../../shared/types/connection';
import type {
  ApplyMutationsRequest,
  DDLChangeRequest,
  ErDiagramData,
  ErEdge,
  ErTableNode,
  TableDataRequest,
} from '../../shared/types/database';
import type {
  EsRestRequest,
  EsSearchRequest,
  MongoCommandRequest,
  MongoFindRequest,
  RedisMutationRequest,
  RedisScanRequest,
} from '../../shared/types/nosql';
import type {
  AppSettings,
  ExportRequest,
  ExportResult,
  HistoryEntry,
  ImportRequest,
  ImportResult,
  SavedSnippet,
} from '../../shared/types/workspace';
import type { AgentStore } from '../agent/agentStore';
import { testModelProfile } from '../agent/llmClient';
import type { AgentOrchestrator } from '../agent/orchestrator';
import { ConnectionRegistry } from '../drivers/registry';
import { exportDatasetToFile, importDatasetFromFile } from '../io/importExport';
import type { LocalBridgeServer } from '../mcp/localBridgeServer';
import { exportConnections } from '../storage/exportConnection';
import { AppStore } from '../storage/appStore';

export function registerIpcHandlers(params: {
  access: WorkspaceAccess;
  getMainWindow: () => BrowserWindow | null;
  store: AppStore;
  registry: ConnectionRegistry;
  agentStore: AgentStore;
  orchestrator: AgentOrchestrator;
  mcpBridge: LocalBridgeServer;
  onThemeChanged: (theme: AppSettings['theme']) => void;
}): void {
  const { getMainWindow, store, registry, agentStore, orchestrator, mcpBridge } = params;

  const { handle } = params.access;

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
  handle('conn:list', () => ({
    connections: store.getConnections(),
    groups: store.getGroups(),
    tagNames: store.getTagNames(),
  }));

  handle('conn:save', async (_e, config: ConnectionConfig, groupName?: string) => {
    // A changed endpoint must never inherit the old authenticated session.
    registry.plugins.connector(config);
    const saved = store.saveConnection(config, groupName);
    if (config.id) await registry.disconnect(config.id);
    return saved;
  });

  handle('conn:duplicate', (_e, id: string) => store.duplicateConnection(id));

  handle('conn:delete', async (_e, id: string) => {
    await registry.disconnect(id);
    store.deleteConnection(id);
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
  handle('conn:cancelTest', (event,requestId:string)=>{
    if(typeof requestId==='string' && requestId) registry.cancelTest(event.sender.id+'/'+requestId);
  });
  handle('conn:test', async (event, config: ConnectionConfig, requestId?:string) => {
    const prior = store.getConnectionById(config.id);
    await params.access.confirm(config, config.env === 'prod' || prior?.env === 'prod', true);
    if (prior?.updatedAt !== store.getConnectionById(config.id)?.updatedAt) throw new Error('原连接已变化，请重新测试。');
    const resolved = store.resolveConnection(config);
    if(!requestId) return registry.testConnection(resolved);
    const sender=event.sender;
    const id=sender.id+'/'+requestId;
    const stop=()=>registry.cancelTest(id);
    sender.once('destroyed',stop);
    try {
      return await registry.testConnection(resolved, {requestId:id, report:step=>{
        if(!sender.isDestroyed()) sender.send('conn:progress',requestId,step);
      }});
    } finally {sender.removeListener('destroyed',stop);}
  });

  handle('conn:connect', async (_e, id: string) => {
    const config = store.getConnectionById(id);
    if (!config) {
      throw new Error('Connection configuration not found.');
    }
    await params.access.confirm(config, config.env === 'prod', false);
    if (store.getConnectionById(id)?.updatedAt !== config.updatedAt) throw new Error('连接已变化，请重新连接。');
    return registry.connect(store.resolveConnection(config));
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

  // ─── SQL Handlers ────────────────────────────────────────────
  handle('sql:getSchemaTree', async (_e, connectionId: string) => {
    return registry.getSqlAdapter(connectionId).getSchemaTree();
  });

  handle(
    'sql:getTableStructure',
    async (_e, connectionId: string, database: string, table: string, schema?: string) => {
      return registry.getSqlAdapter(connectionId).getTableStructure(database, table, schema);
    }
  );

  handle(
    'sql:getErDiagram',
    async (_e, connectionId: string, database: string, schema?: string): Promise<ErDiagramData> => {
      const adapter = registry.getSqlAdapter(connectionId);
      const tree = await adapter.getSchemaTree();
      const dbNode = tree.databases.find((d) => d.name === database) || tree.databases[0];
      if (!dbNode) {
        return { database, schema, tables: [], edges: [] };
      }

      let tableEntries = dbNode.tables || [];
      if (dbNode.schemas) {
        const sc =
          (schema ? dbNode.schemas.find((s) => s.name === schema) : undefined) ||
          dbNode.schemas.find((s) => s.name === 'public' || s.name === 'dbo') ||
          dbNode.schemas[0];
        tableEntries = sc ? sc.tables : [];
      }

      // Limit to 60 tables to keep ER layout responsive
      const capped = tableEntries.slice(0, 60);
      const tables: ErTableNode[] = [];
      const edges: ErEdge[] = [];

      for (const tbl of capped) {
        try {
          const struct = await adapter.getTableStructure(
            dbNode.name,
            tbl.name,
            tbl.schema || schema
          );
          tables.push({
            table: tbl.name,
            schema: tbl.schema || schema,
            columns: struct.columns,
          });
          for (const fk of struct.foreignKeys) {
            edges.push({
              id: `${tbl.name}.${fk.column}->${fk.referencedTable}.${fk.referencedColumn}`,
              name: fk.name,
              fromTable: tbl.name,
              fromColumn: fk.column,
              toTable: fk.referencedTable,
              toColumn: fk.referencedColumn,
            });
          }
        } catch {
          // Skip unreadable tables
        }
      }

      return { database: dbNode.name, schema, tables, edges };
    }
  );

  handle('sql:getTableData', async (_e, req: TableDataRequest) => {
    return registry.getSqlAdapter(req.connectionId).getTableData(req);
  });

  const runningSql=new Map<string,AbortController>();
  handle('sql:cancelQuery', (event,requestId:string)=>{
    runningSql.get(event.sender.id+'/'+requestId)?.abort();
  });
  handle('sql:executeQuery', async (event, connectionId:string, sql:string, database?:string,requestId?:string)=>{
    const adapter=registry.getSqlAdapter(connectionId);
    if(!requestId)return adapter.executeQuery(sql,database);
    const key=event.sender.id+'/'+requestId;
    if(runningSql.has(key))throw new Error('查询正在执行中。');
    const controller=new AbortController();
    const stop=()=>controller.abort();
    const sender=event.sender;
    runningSql.set(key,controller);
    sender.once('destroyed',stop);
    try {return await adapter.executeQuery(sql,database,controller.signal);}
    finally {sender.removeListener('destroyed',stop);runningSql.delete(key);}
  });

  handle('sql:applyMutations', async (_e, req: ApplyMutationsRequest) => {
    return registry.getSqlAdapter(req.connectionId).applyMutations(req);
  });

  handle('sql:previewDDL', async (_e, req: DDLChangeRequest) => {
    return registry.getSqlAdapter(req.connectionId).previewDDL(req);
  });

  handle('sql:applyDDL', async (_e, req: DDLChangeRequest) => {
    return registry.getSqlAdapter(req.connectionId).applyDDL(req);
  });

  // ─── MongoDB Handlers ────────────────────────────────────────
  handle('mongo:getDatabases', async (_e, connectionId: string) => {
    return registry.getMongoAdapter(connectionId).getDatabases();
  });

  handle('mongo:findDocuments', async (_e, req: MongoFindRequest) => {
    return registry.getMongoAdapter(req.connectionId).findDocuments(req);
  });

  handle(
    'mongo:insertDocument',
    async (_e, connectionId: string, database: string, collection: string, docJson: string) => {
      return registry.getMongoAdapter(connectionId).insertDocument(database, collection, docJson);
    }
  );

  handle(
    'mongo:updateDocument',
    async (
      _e,
      connectionId: string,
      database: string,
      collection: string,
      idValue: unknown,
      docJson: string
    ) => {
      return registry
        .getMongoAdapter(connectionId)
        .updateDocument(database, collection, idValue, docJson);
    }
  );

  handle(
    'mongo:deleteDocument',
    async (_e, connectionId: string, database: string, collection: string, idValue: unknown) => {
      return registry.getMongoAdapter(connectionId).deleteDocument(database, collection, idValue);
    }
  );

  handle('mongo:executeCommand', async (_e, req: MongoCommandRequest) => {
    return registry.getMongoAdapter(req.connectionId).executeCommand(req);
  });

  // ─── Redis Handlers ──────────────────────────────────────────
  handle('redis:getDatabases', async (_e, connectionId: string) => {
    return registry.getRedisAdapter(connectionId).getDatabases();
  });

  handle('redis:scanKeys', async (_e, req: RedisScanRequest) => {
    return registry.getRedisAdapter(req.connectionId).scanKeys(req);
  });

  handle('redis:getKeyDetail', async (_e, connectionId: string, db: number, key: string) => {
    return registry.getRedisAdapter(connectionId).getKeyDetail(db, key);
  });

  handle(
    'redis:mutateKey',
    async (_e, connectionId: string, mutation: RedisMutationRequest) => {
      return registry.getRedisAdapter(connectionId).mutateKey(mutation);
    }
  );

  handle(
    'redis:executeCommand',
    async (_e, connectionId: string, db: number, commandLine: string) => {
      return registry.getRedisAdapter(connectionId).executeCommand(db, commandLine);
    }
  );

  handle(
    'redis:deleteByPattern',
    async (_e, connectionId: string, db: number, pattern: string) => {
      return registry.getRedisAdapter(connectionId).deleteByPattern(db, pattern);
    }
  );

  // ─── Elasticsearch Handlers ──────────────────────────────────
  handle('es:getIndices', async (_e, connectionId: string) => {
    return registry.getEsAdapter(connectionId).getIndices();
  });

  handle('es:search', async (_e, req: EsSearchRequest) => {
    return registry.getEsAdapter(req.connectionId).search(req);
  });

  handle(
    'es:indexDocument',
    async (_e, connectionId: string, index: string, docJson: string, id?: string) => {
      return registry.getEsAdapter(connectionId).indexDocument(index, docJson, id);
    }
  );

  handle('es:deleteDocument', async (_e, connectionId: string, index: string, id: string) => {
    return registry.getEsAdapter(connectionId).deleteDocument(index, id);
  });

  handle('es:executeRest', async (_e, req: EsRestRequest) => {
    return registry.getEsAdapter(req.connectionId).executeRest(req);
  });

  // ─── SSH PTY Shell & SFTP Handlers ───────────────────────────
  const shellOwnerMap = new Map<string, string>();

  handle('ssh:openShell', async (_e, connectionId: string, cols: number, rows: number) => {
    const adapter = registry.getSshAdapter(connectionId);
    const res = await adapter.openShell(
      cols,
      rows,
      (sessionId, data) => {
        const win = getMainWindow();
        if (win && !win.isDestroyed()) {
          win.webContents.send('ssh:shell:data', { sessionId, data });
        }
      },
      (sessionId, reason) => {
        shellOwnerMap.delete(sessionId);
        const win = getMainWindow();
        if (win && !win.isDestroyed()) {
          win.webContents.send('ssh:shell:closed', { sessionId, reason });
        }
      }
    );
    shellOwnerMap.set(res.sessionId, connectionId);
    return res;
  });

  handle('ssh:writeShell', (_e, sessionId: string, data: string) => {
    const connId = shellOwnerMap.get(sessionId);
    if (!connId) return;
    try {
      registry.getSshAdapter(connId).writeShell(sessionId, data);
    } catch {
      // session already disconnected
    }
  });

  handle('ssh:resizeShell', (_e, sessionId: string, cols: number, rows: number) => {
    const connId = shellOwnerMap.get(sessionId);
    if (!connId) return;
    try {
      registry.getSshAdapter(connId).resizeShell(sessionId, cols, rows);
    } catch {
      // ignore
    }
  });

  handle('ssh:closeShell', (_e, sessionId: string) => {
    const connId = shellOwnerMap.get(sessionId);
    shellOwnerMap.delete(sessionId);
    if (!connId) return;
    try {
      registry.getSshAdapter(connId).closeShell(sessionId);
    } catch {
      // ignore
    }
  });

  handle('ssh:execCommand', async (_e, connectionId: string, command: string) => {
    return registry.getSshAdapter(connectionId).execCommand(command);
  });

  handle('ssh:getServerInfo', async (_e, connectionId: string) => {
    return registry.getSshAdapter(connectionId).getServerInfo();
  });

  handle('sftp:listDir', async (_e, connectionId: string, remotePath?: string) => {
    return registry.getSshAdapter(connectionId).listDir(remotePath);
  });

  handle('sftp:readFile', async (_e, connectionId: string, remotePath: string) => {
    return registry.getSshAdapter(connectionId).readFile(remotePath);
  });

  handle(
    'sftp:writeFile',
    async (_e, connectionId: string, remotePath: string, content: string) => {
      return registry.getSshAdapter(connectionId).writeFile(remotePath, content);
    }
  );

  handle('sftp:mkdir', async (_e, connectionId: string, remotePath: string) => {
    return registry.getSshAdapter(connectionId).mkdir(remotePath);
  });

  handle('sftp:createFile', async (_e, connectionId: string, remotePath: string) => {
    return registry.getSshAdapter(connectionId).createFile(remotePath);
  });

  handle(
    'sftp:rename',
    async (_e, connectionId: string, oldPath: string, newPath: string) => {
      return registry.getSshAdapter(connectionId).rename(oldPath, newPath);
    }
  );

  handle(
    'sftp:deleteEntry',
    async (_e, connectionId: string, remotePath: string, isDirectory: boolean) => {
      return registry.getSshAdapter(connectionId).deleteEntry(remotePath, isDirectory);
    }
  );

  handle(
    'sftp:chmod',
    async (_e, connectionId: string, remotePath: string, modeOctal: string) => {
      return registry.getSshAdapter(connectionId).chmod(remotePath, modeOctal);
    }
  );

  handle(
    'sftp:uploadFiles',
    async (_e, connectionId: string, remoteDir: string, localPaths?: string[]) => {
      try {
        let paths = localPaths;
        if (!paths || paths.length === 0) {
          const win = getMainWindow();
          const opts = {
            title: `上传文件至 ${remoteDir}`,
            properties: ['openFile' as const, 'multiSelections' as const],
          };
          const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
          if (res.canceled || res.filePaths.length === 0) {
            return { success: false, canceled: true, uploaded: 0 };
          }
          paths = res.filePaths;
        }

        const adapter = registry.getSshAdapter(connectionId);
        let uploaded = 0;
        for (const lp of paths) {
          if (!fs.existsSync(lp) || fs.statSync(lp).isDirectory()) continue;
          await adapter.uploadFile(lp, remoteDir, (ev) => {
            const win = getMainWindow();
            if (win && !win.isDestroyed()) {
              win.webContents.send('sftp:progress', ev);
            }
          });
          uploaded++;
        }
        return { success: true, uploaded };
      } catch (err) {
        return {
          success: false,
          uploaded: 0,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
  );

  handle('sftp:downloadFile', async (_e, connectionId: string, remotePath: string) => {
    try {
      const win = getMainWindow();
      const baseName = remotePath.split('/').pop() || 'download';
      const opts = {
        title: `下载 ${baseName}`,
        defaultPath: baseName,
      };
      const res = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
      if (res.canceled || !res.filePath) {
        return { success: false, canceled: true };
      }

      const adapter = registry.getSshAdapter(connectionId);
      await adapter.downloadFile(remotePath, res.filePath, (ev) => {
        const w = getMainWindow();
        if (w && !w.isDestroyed()) {
          w.webContents.send('sftp:progress', ev);
        }
      });
      return { success: true, localPath: res.filePath };
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  // ─── Workspace (History / Snippets / Settings) ───────────────
  handle('workspace:getHistory', () => store.getHistory());
  handle('workspace:addHistory', (_e, entry: Omit<HistoryEntry, 'id' | 'executedAt'>) =>
    store.addHistory(entry)
  );
  handle('workspace:clearHistory', () => store.clearHistory());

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
    if ('theme' in settings) params.onThemeChanged(saved.theme);
    return saved;
  });

  // ─── Data Import / Export ────────────────────────────────────
  handle('io:exportData', async (_e, req: ExportRequest): Promise<ExportResult> => {
    try {
      const win = getMainWindow();
      const ext = req.format;
      const defaultName = `${req.tableOrCollection}.${ext}`;
      const filters = [
        { name: `${ext.toUpperCase()} Files`, extensions: [ext] },
        { name: 'All Files', extensions: ['*'] },
      ];
      const saveRes = win
        ? await dialog.showSaveDialog(win, {
            title: `导出 ${req.tableOrCollection} 为 ${ext.toUpperCase()}`,
            defaultPath: defaultName,
            filters,
          })
        : await dialog.showSaveDialog({
            title: `导出 ${req.tableOrCollection} 为 ${ext.toUpperCase()}`,
            defaultPath: defaultName,
            filters,
          });

      if (saveRes.canceled || !saveRes.filePath) {
        return { success: false, canceled: true };
      }

      const { rowCount } = await exportDatasetToFile(saveRes.filePath, req, registry);
      return { success: true, filePath: saveRes.filePath, rowCount };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  handle('io:importData', async (_e, req: ImportRequest): Promise<ImportResult> => {
    try {
      let filePath = req.filePath;
      if (!filePath) {
        const win = getMainWindow();
        const ext = req.format;
        const openRes = win
          ? await dialog.showOpenDialog(win, {
              title: `选择要导入的 ${ext.toUpperCase()} 文件`,
              properties: ['openFile'],
              filters: [
                { name: `${ext.toUpperCase()} Files`, extensions: [ext] },
                { name: 'All Files', extensions: ['*'] },
              ],
            })
          : await dialog.showOpenDialog({
              title: `选择要导入的 ${ext.toUpperCase()} 文件`,
              properties: ['openFile'],
              filters: [
                { name: `${ext.toUpperCase()} Files`, extensions: [ext] },
                { name: 'All Files', extensions: ['*'] },
              ],
            });
        if (openRes.canceled || openRes.filePaths.length === 0) {
          return { success: false, canceled: true };
        }
        filePath = openRes.filePaths[0];
      }

      const { importedCount } = await importDatasetFromFile(filePath, req, registry);
      return { success: true, filePath, importedCount };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // ─── AI Agent & Model Hub Handlers ───────────────────────────
  handle('agent:getConfig', () => agentStore.publicConfig());
  handle('agent:saveConfig', (_e, patch: Partial<AgentConfig>) => {
    agentStore.saveConfig(patch);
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

  handle('agent:run', async (_e, req: AgentRunRequest) => {
    const revision = params.access.epoch;
    void orchestrator.run(req, (ev) => {
      if (revision !== params.access.epoch) return;
      const win = getMainWindow();
      if (win && !win.isDestroyed()) {
        win.webContents.send('agent:stream', ev);
      }
    }).catch(() => {
      const win = getMainWindow();
      if (win && !win.isDestroyed() && revision === params.access.epoch) {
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

  handle('mcp:updateConfig', async (_e, patch: Partial<McpBridgeConfig>) => {
    const cur = agentStore.getConfig().mcpBridge;
    agentStore.saveConfig({ mcpBridge: { ...cur, ...patch } });
    return mcpBridge.syncWithConfig();
  });

  handle('mcp:regenerateToken', async () => {
    agentStore.regenerateBridgeToken();
    return mcpBridge.syncWithConfig();
  });
}

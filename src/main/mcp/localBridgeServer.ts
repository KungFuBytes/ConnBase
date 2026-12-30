import {isBridgeFile} from '../../shared/utils/bridgeFile';
import { isProduction } from '../../shared/utils/production';
import type { WorkspaceAccess } from '../security/access';
import {version} from '../../../package.json';
import crypto from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {allowedTool,allowsConnection,matchClient} from './clientPolicy';
import {pluginDescriptors,routePlugin} from './discovery';
import type {McpClient,McpClientChange} from '../../shared/types/agent';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { McpBridgeConfig, McpBridgeStatus } from '../../shared/types/agent';
import type { ConnectionConfig } from '../../shared/types/connection';
import type { ExportFormat } from '../../shared/types/workspace';
import { isSqlDb, type SqlDialect } from '../../shared/utils/sqlUtils';
import type { AgentStore } from '../agent/agentStore';
import { assertReadOnlyShellCommand, assertReadOnlySql } from '../agent/guardrails';
import { createAgentTools, type AgentToolSpec } from '../agent/tools';
import type { ConnectionRegistry } from '../drivers/registry';
import { serializeExportContent } from '../io/exportContent';
import type { PluginCapabilities, PluginCapability } from '../plugins/capabilities';
import { requireValid, isRecord } from '../tools/localToolPackage';
import type { AppStore } from '../storage/appStore';
import { McpSessions, requestId } from './mcpSessions';

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;

export class LocalBridgeServer {
  private server: http.Server | null = null;
  private runningPort = 0;
  private lastError?: string;
  private readonly bridgeFilePath: string;
  private readonly mcpTools: AgentToolSpec[];
  private readonly mcpToolMap: Map<string, AgentToolSpec>;
  private readonly sessions = new McpSessions();

  constructor(
    private readonly userDataDir: string,
    private readonly cliScriptPath: string,
    private readonly store: AppStore,
    private readonly registry: ConnectionRegistry,
    private readonly agentStore: AgentStore,
    private readonly plugins: Pick<PluginCapabilities, 'list'>,
    private readonly access?: WorkspaceAccess,
  ) {
    this.bridgeFilePath = path.join(userDataDir, 'bridge.json');
    // Expose only safe read-only data & diagnostic tools over MCP (exclude UI-only render_chart)
    this.mcpTools = createAgentTools().filter(
      (t) => t.risk === 'read' && t.name !== 'render_chart'
    );
    this.mcpToolMap = new Map(this.mcpTools.map((t) => [t.name, t]));
  }

  getStatus(): McpBridgeStatus {
    const cfg = this.agentStore.getConfig().mcpBridge;
    const running = Boolean(this.server && this.server.listening);
    const port = running ? this.runningPort : cfg.port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const tools=[
      ...this.mcpTools.map(({name})=>({name,label:name})),
      ...this.visiblePlugins('mcp').map(p=>({name:p.toolName,label:p.info.name,pluginId:p.info.id})),
    ];
    return {
      running,
      port,
      url: baseUrl,
      mcpEndpoint: `${baseUrl}/mcp`,
      cliToken:cfg.cliToken,tools,
      cliScriptPath: this.cliScriptPath,
      bridgeFilePath: this.bridgeFilePath,
      exposedToolCount:tools.length,
      error: this.lastError,
    };
  }

  async syncWithConfig(): Promise<McpBridgeStatus> {
    const epoch = this.access?.epoch;
    const cfg = this.agentStore.getConfig().mcpBridge;
    if (!cfg.enabled) {
      await this.stop();
      return this.getStatus();
    }
    if (this.server && this.server.listening && this.runningPort === cfg.port) {
      this.sessions.reset();
      try {
        this.writeBridgeFile(this.runningPort, cfg.cliToken);
      } catch (error) {
        await this.stop();
        this.lastError=String(error);
      }
      return this.getStatus();
    }
    await this.stop();
    this.access?.requireOpen(epoch);
    await this.start(cfg);
    return this.getStatus();
  }

  async start(cfg?: McpBridgeConfig): Promise<McpBridgeStatus> {
    const epoch = this.access?.epoch;
    const bridgeCfg = cfg ?? this.agentStore.getConfig().mcpBridge;
    if (this.server) await this.stop();
    this.lastError = undefined;

    const srv = http.createServer((req, res) => {
      if (this.access && (!this.access.ready || this.access.epoch !== epoch)) {
        res.writeHead(403).end();
        return;
      }
      void this.handleHttpRequest(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(503);
        res.end();
      });
    });

    try {
      await new Promise<void>((resolve, reject) => {
        srv.once('error', reject);
        srv.listen(bridgeCfg.port, '127.0.0.1', () => {
          srv.off('error', reject);
          resolve();
        });
      });

      if (epoch !== this.access?.epoch) {
        srv.close();
        return this.getStatus();
      }
      const addr = srv.address();
      this.runningPort = typeof addr === 'object' && addr ? addr.port : bridgeCfg.port;
      this.server = srv;
      this.writeBridgeFile(this.runningPort, bridgeCfg.cliToken);
    } catch (err) {
      if(srv.listening)srv.close();
      this.lastError = err instanceof Error ? err.message : String(err);
      this.server = null;
      this.runningPort = 0;
    }

    return this.getStatus();
  }

  /** Remove stale CLI discovery data after abnormal exit, even before vault unlock. */
  static removeDiscoveryFile(directory: string) {
    const file = path.join(directory, 'bridge.json');
    try {
      if (isBridgeFile(JSON.parse(fs.readFileSync(file,'utf8')))) {
        fs.unlinkSync(file);
      }
    } catch { /* Absent or unrecognized files are left untouched. */ }
  }

  async stop(): Promise<void> {
    this.sessions.reset();
    // The process can exit before the async close callback runs.
    LocalBridgeServer.removeDiscoveryFile(this.userDataDir);
    if (this.server) {
      const s = this.server;
      this.server = null;
      this.runningPort = 0;
      await new Promise<void>((resolve) => {
        s.close(() => resolve());
        s.closeAllConnections?.();
      });
    }
  }

  private writeBridgeFile(port: number, cliToken: string): void {
    try {
      fs.mkdirSync(path.dirname(this.bridgeFilePath), { recursive: true });
      LocalBridgeServer.removeDiscoveryFile(this.userDataDir);
      fs.writeFileSync(
        this.bridgeFilePath,
        JSON.stringify({ port, cliToken, pid: process.pid, updatedAt: new Date().toISOString() }, null, 2),
        { mode: 0o600, flag: 'wx' }
      );
    } catch {
      throw Error('无法写入 bridge.json。请检查文件格式与写入权限，原文件已保留。');
    }
  }

  // HTTP sessions identify cancellable calls. Credentials, never a session id, select a policy.
  private identity(req:http.IncomingMessage,channel:'cli'|'mcp'):McpClient|'cli'|undefined{
    const cfg=this.agentStore.getConfig().mcpBridge;
    const match=/^Bearer +([0-9a-f]{64})$/i.exec(req.headers.authorization??'');
    if(!cfg.enabled || !match)return;
    if(channel==='mcp')return matchClient(cfg.clients,match[1]);
    if(crypto.timingSafeEqual(Buffer.from(match[1]),Buffer.from(cfg.cliToken)))return 'cli';
  }

  private current(req:http.IncomingMessage,scope?:McpClient){
    const identity=this.identity(req,scope?'mcp':'cli');
    return scope?isDeepStrictEqual(identity,scope):identity==='cli';
  }

  changeClient(change:McpClientChange){
    const result=this.agentStore.changeMcpClient(change);
    if(change.kind!=='create')this.sessions.reset(result.id);
    return result;
  }

  private isConnectionAllowed(conn:ConnectionConfig,scope?:McpClient):boolean{
    if(scope && !allowsConnection(scope,conn.id))return false;
    const cfg = this.agentStore.getConfig().mcpBridge;
    if (cfg.excludeProd && isProduction(conn)) return false;
    if (cfg.allowedConnectionIds.length > 0 && !cfg.allowedConnectionIds.includes(conn.id)) {
      return false;
    }
    return true;
  }

  private resolveConnection(ref:string,scope?:McpClient):ConnectionConfig{
    const trimmed = ref.trim();
    const all = this.store.getConnections();
    const found =
      all.find((c) => c.id === trimmed) ||
      all.find((c) => c.name === trimmed) ||
      all.find((c) => c.name.toLowerCase() === trimmed.toLowerCase());
    if(scope && (!found || !this.isConnectionAllowed(found,scope)))throw Error('未找到此连接或当前客户端未对其授权');
    if (!found) throw Error('未找到匹配的连接配置，请先运行 connbase ls 查看可用名称。');
    if (!this.isConnectionAllowed(found,scope)) {
      throw new Error(
        `连接「${found.name}」(${found.env.toUpperCase()}) 未对 MCP/CLI 授权暴露，请在桌面端「MCP & CLI 接入」中检查白名单与 PROD 保护设置。`
      );
    }
    return found;
  }

  private async ensureConnected(conn: ConnectionConfig): Promise<void> {
    const status = this.registry.getStatuses()[conn.id]?.status;
    if (status === 'connected') return;
    this.access?.requireOpen();
    if (isProduction(conn) && this.access?.vault.status().confirmProduction) {
      throw new Error('请先在工作台确认并连接生产环境。');
    }
    const st = await this.registry.connect(this.store.resolveConnection(conn),undefined,'internal');
    if (st.status !== 'connected') {
      throw new Error(`自动连接「${conn.name}」失败: ${st.error || 'unknown error'}`);
    }
  }

  private readJsonBody<T = Record<string, unknown>>(req: http.IncomingMessage): Promise<T> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      req.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_BODY_BYTES) {
          req.destroy();
          reject(new Error('Request body too large'));
          return;
        }
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (!raw) {
          resolve({} as T);
          return;
        }
        try {
          resolve(JSON.parse(raw) as T);
        } catch {
          reject(new Error('Invalid JSON payload'));
        }
      });
      req.on('error', reject);
    });
  }

  private sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(Buffer.byteLength(body, 'utf8')),
      'Cache-Control': 'no-store',
    });
    res.end(body);
  }

  private permitsTargets(plugin:PluginCapability,scope?:McpClient):boolean {
    if(scope && !allowedTool(scope,plugin.toolName,plugin.info.id))return false;
    if(scope && plugin.info.kind==='mysql-binlog' && !this.store.getConnections().some(c=>c.type==='mysql' && this.isConnectionAllowed(c,scope)))return false;
    if(!plugin.targets)return true;
    if(!plugin.targets.length || this.agentStore.getConfig().schemaOnlyPrivacy)return false;
    try {
      return plugin.targets.every(({id,revision})=>{
        const saved=this.store.getConnectionById(id);
        if(!saved || saved.updatedAt!==revision || !this.isConnectionAllowed(saved,scope))return false;
        const session=this.registry.getSession(id);
        return session.state.status==='connected' && session.config.id===id &&
          session.config.updatedAt===revision && this.isConnectionAllowed(session.config,scope);
      });
    }catch{return false;}
  }

  private visiblePlugins(channel:'mcp'|'cli',scope?:McpClient){
    return this.plugins.list(channel).filter(plugin=>this.permitsTargets(plugin,scope));
  }

  private async invokePlugin(
    channel: 'mcp' | 'cli',
    plugin: PluginCapability,
    args: unknown,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    controller = new AbortController(),scope?:McpClient,
  ) {
    const start = performance.now();
    const cancel = () => controller.abort();
    const {id, version} = plugin.info;
    const auditName=plugin.info.action?id+'/'+plugin.info.action:id;
    let target: ConnectionConfig | undefined;
    let success = false;
    const checkAccess = () => {
      controller.signal.throwIfAborted();
      const config = this.agentStore.getConfig();
      requireValid(!res.destroyed && config.mcpBridge.enabled && this.current(req,scope),'桥接已停止或授权已变更');
      requireValid(this.permitsTargets(plugin,scope),'该连接动作已不在桥接授权范围');
      if (!target) return;
      const current = this.store.getConnectionById(target.id);
      requireValid(current?.type==='mysql' && current.updatedAt===target.updatedAt && this.isConnectionAllowed(current,scope)
        && !config.schemaOnlyPrivacy,'连接授权已变更或已开启结构保护');
      const session = this.registry.getSession(target.id);
      requireValid(session.config.type==='mysql' && this.isConnectionAllowed(session.config,scope) &&
        session.config.id===current.id && session.config.updatedAt===current.updatedAt &&
        session.config.host===current.host && session.config.port===current.port && session.state.status==='connected',
        '请先在工作台重新连接此 MySQL 实例');
    };
    res.once('close',cancel);
    try {
      checkAccess();
      const result = await plugin.invoke(args, {
        checkAccess, signal:controller.signal,
        resolveMySQL: ref => {
          target = this.resolveConnection(ref,scope);
          checkAccess();
          return target.id;
        },
      });
      checkAccess();
      success = true;
      return result;
    } finally {
      res.off('close',cancel);
      // Do not persist arguments, plugin output or exception text in the audit log.
      this.agentStore.addAuditLog({
        toolName:'['+channel.toUpperCase()+'] '+auditName, risk:'read',mcpClientId:scope?.id,
        connectionId:plugin.targets?.length===1?plugin.targets[0].id:target?.id,
        connectionName:plugin.targets?.map(t=>t.name).join(' / ')??target?.name,
        summary:'插件 '+auditName+' v'+version+(success?' 调用完成':controller.signal.aborted?' 调用已取消':' 调用失败或已阻止'),
        decision:success?'auto':'blocked', success, durationMs:Math.round(performance.now()-start),
      });
    }
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;
    const method = (req.method || 'GET').toUpperCase();

    const host='127.0.0.1:'+this.runningPort;
    if(req.headers.host!==host || (req.headers.origin!==undefined && req.headers.origin!=='http://'+host)){
      res.writeHead(403).end();return;
    }
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/health') {
      this.sendJson(res, 200, {
        ok: true,
        app: 'nexusdb-studio',
        version,
        mcpEndpoint: '/mcp',
      });
      return;
    }

    const identity=this.identity(req,pathname==='/mcp'?'mcp':'cli');
    if (!identity) {
      this.sendJson(res, 401, { error: 'Unauthorized: invalid or missing Bearer token.' });
      return;
    }

    try {
      // ─── MCP Streamable HTTP Endpoint ─────────────────────────
      if (identity!=='cli') {
        const session = req.headers['mcp-session-id'];
        if (session !== undefined && (typeof session !== 'string' || !this.sessions.find(session,identity.id))) {
          res.writeHead(404).end();
          return;
        }
        if (method === 'DELETE') {
          if (!session) { res.writeHead(400).end(); return; }
          this.sessions.close(session,identity.id);
          res.writeHead(204).end();
          return;
        }
        if (method !== 'POST') {
          this.sendJson(res, 405, { error: 'Method Not Allowed. Send JSON-RPC 2.0 via POST /mcp.' });
          return;
        }
        const rpc = await this.readJsonBody<JsonRpcRequest>(req);
        if (res.destroyed) return;
        if (!this.current(req,identity)) { res.writeHead(401).end(); return; }
        await this.serveMcp(rpc,req,res,identity,session);
        return;
      }

      // ─── CLI REST Endpoints ───────────────────────────────────
      if (method === 'GET' && pathname === '/api/v1/plugins') {
        this.sendJson(res, 200, { plugins:this.visiblePlugins('cli').map(p=>p.info) });
        return;
      }
      if (method === 'POST' && pathname === '/api/v1/plugins/run') {
        const body = await this.readJsonBody<unknown>(req);
        requireValid(isRecord(body) && typeof body.id==='string' && isRecord(body.arguments)
          && Object.keys(body).every(k=>k==='id'||k==='arguments'||k==='action'||k==='target') &&
          (!Object.hasOwn(body,'target') || (typeof body.target==='string' && typeof body.action==='string')) &&
          (!Object.hasOwn(body,'action') || (typeof body.action==='string' && /^[a-z][a-z0-9_]{0,23}$/.test(body.action))),
          '请提供插件 id、arguments 和已声明的动作');
        const plugin = this.visiblePlugins('cli').find(p=>p.info.id===body.id && p.info.action===body.action &&
          p.info.target===body.target);
        if (!plugin) {
          this.sendJson(res,404,{error:'插件未安装、已停用或未授权 CLI 调用'});
          return;
        }
        const result = await this.invokePlugin('cli',plugin,body.arguments,req,res);
        this.sendJson(res,200,{result});
        return;
      }
      if (method === 'GET' && pathname === '/api/v1/connections') {
        const statuses = this.registry.getStatuses();
        const connections = this.store
          .getConnections()
          .filter((c) => this.isConnectionAllowed(c))
          .map((c) => ({
            id: c.id,
            name: c.name,
            type: c.type,
            env: c.env,
            target: c.type === 'sqlite' ? c.filePath : `${c.host}:${c.port}`,
            database: c.database || '',
            readOnly: Boolean(c.readOnly),
            connected: statuses[c.id]?.status === 'connected',
            serverVersion: statuses[c.id]?.serverVersion || '',
          }));
        this.sendJson(res, 200, { connections });
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/test') {
        const body = await this.readJsonBody<{ connection: string }>(req);
        const conn = this.resolveConnection(String(body.connection || ''));
        const result = await this.registry.testConnection(conn);
        this.sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/schema') {
        const body = await this.readJsonBody<{
          connection: string;
          database?: string;
          table?: string;
          schema?: string;
        }>(req);
        const conn = this.resolveConnection(String(body.connection || ''));
        await this.ensureConnected(conn);

        if (isSqlDb(conn.type)) {
          const adapter = this.registry.getSqlAdapter(conn.id);
          if (body.table) {
            const tree = await adapter.getSchemaTree();
            const dbName = body.database || conn.database || tree.databases[0]?.name || '';
            const struct = await adapter.getTableStructure(dbName, body.table, body.schema);
            this.sendJson(res, 200, { kind: 'table', structure: struct });
          } else {
            const tree = await adapter.getSchemaTree();
            this.sendJson(res, 200, { kind: 'sql', tree });
          }
          return;
        }
        if (conn.type === 'mongodb') {
          const dbs = await this.registry.getMongoAdapter(conn.id).getDatabases();
          this.sendJson(res, 200, { kind: 'mongodb', databases: dbs });
          return;
        }
        if (conn.type === 'redis') {
          const dbs = await this.registry.getRedisAdapter(conn.id).getDatabases();
          this.sendJson(res, 200, { kind: 'redis', databases: dbs });
          return;
        }
        if (conn.type === 'elasticsearch') {
          const indices = await this.registry.getEsAdapter(conn.id).getIndices();
          this.sendJson(res, 200, { kind: 'elasticsearch', indices });
          return;
        }
        this.sendJson(res, 400, { error: `类型 ${conn.type} 不支持 schema 命令。` });
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/query') {
        const start = performance.now();
        const body = await this.readJsonBody<{
          connection: string;
          sql: string;
          database?: string;
          allowWrite?: boolean;
        }>(req);
        const conn = this.resolveConnection(String(body.connection || ''));
        if (!isSqlDb(conn.type)) {
          throw new Error(`连接「${conn.name}」不是 SQL 数据库 (${conn.type})。`);
        }
        const sqlText = String(body.sql || '').trim();
        if (!body.allowWrite) {
          assertReadOnlySql(sqlText,conn.type);
        } else if (conn.readOnly) {
          throw new Error(`连接「${conn.name}」已开启只读锁，拒绝写入。`);
        }
        await this.ensureConnected(conn);
        const resQuery = await this.registry
          .getSqlAdapter(conn.id)
          .executeQuery(sqlText, body.database || conn.database || undefined);

        this.agentStore.addAuditLog({
          toolName: '[CLI] sql_query',
          risk: body.allowWrite ? 'write' : 'read',
          connectionName: conn.name,
          summary: sqlText.slice(0, 120),
          decision: body.allowWrite ? 'approved' : 'auto',
          success: !resQuery.hasError,
          durationMs: Math.round(performance.now() - start),
        });
        this.sendJson(res, 200, resQuery);
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/redis') {
        const start = performance.now();
        const body = await this.readJsonBody<{
          connection: string;
          command: string;
          db?: number;
        }>(req);
        const conn = this.resolveConnection(String(body.connection || ''));
        await this.ensureConnected(conn);
        const result = await this.registry
          .getRedisAdapter(conn.id)
          .executeCommand(Number(body.db ?? conn.redisDb ?? 0), String(body.command || ''));
        this.agentStore.addAuditLog({
          toolName: '[CLI] redis',
          risk: 'read',
          connectionName: conn.name,
          summary: String(body.command || '').slice(0, 120),
          decision: 'auto',
          success: !result.isError,
          durationMs: Math.round(performance.now() - start),
        });
        this.sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/mongo') {
        const body = await this.readJsonBody<{
          connection: string;
          database: string;
          collection: string;
          filterJson?: string;
          sortJson?: string;
          limit?: number;
        }>(req);
        const conn = this.resolveConnection(String(body.connection || ''));
        await this.ensureConnected(conn);
        const result = await this.registry.getMongoAdapter(conn.id).findDocuments({
          connectionId: conn.id,
          database: body.database || conn.database || 'test',
          collection: String(body.collection || ''),
          filterJson: body.filterJson || '{}',
          sortJson: body.sortJson || '{}',
          page: 1,
          pageSize: Math.min(200, Number(body.limit) || 20),
        });
        this.sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/es') {
        const body = await this.readJsonBody<{
          connection: string;
          index?: string;
          queryJson?: string;
          limit?: number;
        }>(req);
        const conn = this.resolveConnection(String(body.connection || ''));
        await this.ensureConnected(conn);
        const es = this.registry.getEsAdapter(conn.id);
        if (!body.index) {
          this.sendJson(res, 200, { indices: await es.getIndices() });
        } else {
          const result = await es.search({
            connectionId: conn.id,
            index: body.index,
            queryJson: body.queryJson,
            page: 1,
            pageSize: Math.min(200, Number(body.limit) || 20),
          });
          this.sendJson(res, 200, result);
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/ssh') {
        const start = performance.now();
        const body = await this.readJsonBody<{
          connection: string;
          command: string;
          allowWrite?: boolean;
        }>(req);
        const conn = this.resolveConnection(String(body.connection || ''));
        const cmd = String(body.command || '').trim();
        if (!body.allowWrite) {
          assertReadOnlyShellCommand(cmd);
        } else if (conn.readOnly) {
          throw new Error(`连接「${conn.name}」为只读模式。`);
        }
        await this.ensureConnected(conn);
        const result = await this.registry.getSshAdapter(conn.id).execCommand(cmd);
        this.agentStore.addAuditLog({
          toolName: '[CLI] ssh_exec',
          risk: body.allowWrite ? 'write' : 'read',
          connectionName: conn.name,
          summary: cmd.slice(0, 120),
          decision: body.allowWrite ? 'approved' : 'auto',
          success: result.code === 0,
          durationMs: Math.round(performance.now() - start),
        });
        this.sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/sftp/ls') {
        const body = await this.readJsonBody<{ connection: string; remotePath?: string }>(req);
        const conn = this.resolveConnection(String(body.connection || ''));
        await this.ensureConnected(conn);
        const result = await this.registry.getSshAdapter(conn.id).listDir(body.remotePath);
        this.sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/sftp/read') {
        const body = await this.readJsonBody<{ connection: string; remotePath: string }>(req);
        const conn = this.resolveConnection(String(body.connection || ''));
        await this.ensureConnected(conn);
        const result = await this.registry.getSshAdapter(conn.id).readFile(String(body.remotePath));
        this.sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/export') {
        const body = await this.readJsonBody<{
          connection: string;
          database?: string;
          schema?: string;
          table: string;
          format?: ExportFormat;
        }>(req);
        const conn = this.resolveConnection(String(body.connection || ''));
        await this.ensureConnected(conn);
        const format: ExportFormat = body.format || 'csv';

        let rows: Record<string, unknown>[] = [];
        let dbName = body.database || conn.database || '';
        if (isSqlDb(conn.type)) {
          const sqlAdapter = this.registry.getSqlAdapter(conn.id);
          if (!dbName) {
            const tree = await sqlAdapter.getSchemaTree();
            dbName = tree.databases[0]?.name || '';
          }
          rows = await sqlAdapter.getAllRows(dbName, body.table, body.schema);
        } else if (conn.type === 'mongodb') {
          rows = await this.registry.getMongoAdapter(conn.id).getAllDocuments(dbName || 'test', body.table);
        } else if (conn.type === 'elasticsearch') {
          rows = await this.registry.getEsAdapter(conn.id).getAllDocuments(body.table);
        } else {
          throw new Error(`引擎 ${conn.type} 不支持数据导出。`);
        }

        const dialect: SqlDialect = isSqlDb(conn.type) ? conn.type : 'sqlite';
        const content = serializeExportContent({
          rows,
          format,
          tableOrCollection: body.table,
          dialect,
          database: dbName,
          schema: body.schema,
        });
        this.sendJson(res, 200, { rowCount: rows.length, format, content });
        return;
      }

      this.sendJson(res, 404, { error: `Unknown endpoint: ${method} ${pathname}` });
    } catch (err) {
      this.sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private async serveMcp(rpc:JsonRpcRequest,req:http.IncomingMessage,res:http.ServerResponse,scope:McpClient,session?:string){
    const client=session?this.sessions.find(session,scope.id):undefined;
    if (session && !client) { res.writeHead(404).end(); return; }
    const invalid = (message: string) => this.sendJson(res, 200, {
      jsonrpc:'2.0', id:requestId(rpc?.id) ? rpc.id : null, error:{ code:-32600, message },
    });
    if (!isRecord(rpc) || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') return invalid('无效的 MCP 请求');
    if (rpc.method === 'notifications/cancelled') {
      const id = isRecord(rpc.params) ? rpc.params.requestId : undefined;
      // Stateless requests are cancelled by closing their HTTP response only.
      if (!Object.hasOwn(rpc,'id') && requestId(id)) client?.calls.get(id)?.abort();
      res.writeHead(202).end();
      return;
    }
    if (rpc.method === 'initialize') {
      if (session || !requestId(rpc.id)) return invalid('请用新请求初始化 MCP 会话');
      const created = this.sessions.open(scope.id);
      if (!created) { res.writeHead(503).end(); return; }
      res.setHeader('Mcp-Session-Id', created);
    }
    const call = rpc.method === 'tools/call';
    const task = call && requestId(rpc.id) ? this.sessions.begin(client,rpc.id,scope.id) : undefined;
    if (call && !task) return invalid('请检查请求编号、重复调用和并发上限');
    const stop = () => task?.controller.abort();
    const discard = () => {
      if (!res.destroyed && !res.headersSent) res.writeHead(204).end();
    };
    if (task) {
      res.once('close', stop);
      task.controller.signal.addEventListener('abort', discard, {once:true});
    }
    try {
      const reply=await this.handleMcpRpc(rpc,req,res,scope,task?.controller);
      if(!this.current(req,scope)){discard();return;}
      if (task?.controller.signal.aborted || res.destroyed) return;
      if (reply === null) res.writeHead(202).end();
      else this.sendJson(res, 200, reply);
    } finally {
      res.off('close', stop);
      task?.controller.signal.removeEventListener('abort', discard);
      task?.release();
    }
  }

  private async handleMcpRpc(rpc: JsonRpcRequest, req: http.IncomingMessage, res: http.ServerResponse,
    scope:McpClient,controller?:AbortController):Promise<Record<string,unknown>|null>{
    const id = rpc.id ?? null;
    const method = rpc.method || '';

    if (method === 'notifications/initialized') {
      return null;
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: 'nexusdb-studio',
            version,
          },
          instructions:
            'Only tools and connections granted to this client are available. Refresh tools/list after permission changes.',
        },
      };
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: [
            ...this.mcpTools.filter(t=>allowedTool(scope,t.name)).map(({definition:{function:fn}})=>({
              name:fn.name, description:fn.description, inputSchema:fn.parameters,
            })),
            ...pluginDescriptors(scope,this.visiblePlugins('mcp',scope)),
          ],
        },
      };
    }

    if (method === 'tools/call') {
      const params = (rpc.params || {}) as {
        name?: string;
        arguments?: Record<string, unknown>;
      };
      const toolName = String(params.name || '');
      const toolArgs = { ...(params.arguments || {}) };
      const spec=allowedTool(scope,toolName)?this.mcpToolMap.get(toolName):undefined;

      if (!spec) {
        const route=routePlugin(scope,this.visiblePlugins('mcp',scope),toolName,params.arguments);
        if(route?.action==='invalid')return {jsonrpc:'2.0',id,error:{code:-32602,message:'请核对插件标识、工具名和参数对象'}};
        if(route){
          try {
            const output=route.action==='list'?route.data:
              await this.invokePlugin('mcp',route.plugin,route.args,req,res,controller,scope);
            return {jsonrpc:'2.0',id,result:{content:[{type:'text',text:JSON.stringify(output)}]}};
          } catch (error) {
            const text = error instanceof Error ? error.message : '插件调用失败';
            return { jsonrpc:'2.0', id, result:{isError:true,content:[{type:'text',text}]} };
          }
        }
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Tool not found or not exposed via MCP: ${toolName}` },
        };
      }

      const start = performance.now();
      let targetConn: ConnectionConfig | undefined;

      try {
        if (toolName === 'list_connections') {
          const statuses = this.registry.getStatuses();
          const allowed = this.store
            .getConnections()
            .filter(c=>this.isConnectionAllowed(c,scope))
            .map((c) => ({
              id: c.id,
              name: c.name,
              type: c.type,
              env: c.env,
              host: c.type === 'sqlite' ? c.filePath : `${c.host}:${c.port}`,
              database: c.database,
              connected: statuses[c.id]?.status === 'connected',
            }));
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(allowed, null, 2) }],
            },
          };
        }

        requireValid(typeof toolArgs.connectionId==='string' && !!toolArgs.connectionId.trim(),'请指定已授权的连接');
        const target=this.resolveConnection(toolArgs.connectionId,scope);
        targetConn=target;
        toolArgs.connectionId=target.id;
        const signal=controller?.signal;
        const checkAccess=()=>{
          signal?.throwIfAborted();
          const saved=this.store.getConnectionById(target.id);
          requireValid(this.current(req,scope) && saved?.updatedAt===target.updatedAt && this.isConnectionAllowed(saved,scope),
            '桥接授权或连接已变更');
          const active=this.registry.getSession(target.id);
          requireValid(active?.config.id===target.id && active.config.updatedAt===target.updatedAt &&
            this.isConnectionAllowed(active.config,scope),'请重新连接该目标');
        };
        await this.ensureConnected(target);
        checkAccess();
        const cfg=this.agentStore.getConfig();
        const out = await spec.execute(toolArgs, {
          store: this.store,
          registry: this.registry,
          schemaOnlyPrivacy: cfg.schemaOnlyPrivacy,
          signal,
          emitChart: () => {},
        });
        checkAccess();
        requireValid(this.agentStore.getConfig().schemaOnlyPrivacy===cfg.schemaOnlyPrivacy,'结构保护已变更，请重新查询');

        this.agentStore.addAuditLog({
          toolName: `[MCP] ${toolName}`,
          risk:'read',mcpClientId:scope.id,
          connectionName: targetConn?.name,
          summary: out.summary,
          decision: 'auto',
          success: true,
          durationMs: Math.round(performance.now() - start),
        });

        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(out.data, null, 2) }],
          },
        };
      } catch (err) {
        const msg = controller?.signal.aborted ? 'MCP 调用已取消。' : err instanceof Error ? err.message : String(err);
        this.agentStore.addAuditLog({
          toolName: `[MCP] ${toolName}`,
          risk:'read',mcpClientId:scope.id,
          connectionName: targetConn?.name,
          summary: msg,
          decision: 'blocked',
          success: false,
          durationMs: Math.round(performance.now() - start),
        });

        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `Error: ${msg}` }],
          },
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Unsupported MCP method: ${method}` },
    };
  }
}

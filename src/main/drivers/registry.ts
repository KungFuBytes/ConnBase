import type {
  ActiveConnectionState,
  ConnectionConfig,
  ConnectionTestResult,
  ConnectionStep,
} from '../../shared/types/connection';
import { connectionFailure, safeServerVersion } from './connectionDiagnosis';
import { driverConfig, jumpConfig, sessionConfig } from './driverCredentials';
import { PluginHost } from '../plugins/pluginHost';
import { reportPluginFailure } from '../diagnostics/capture';
import type { ActiveSshTunnel } from '../../../sdk/driver';
import type { ConnectorPlugin } from '../../shared/plugins/catalog';
import type {
  AnyDatabaseAdapter,
  EsAdapter,
  MongoAdapter,
  RedisAdapter,
  SqlAdapter,
  SshAdapter,
} from '../../../sdk/driver';

interface Providers {
  driver?: ConnectorPlugin;
  jump?: ConnectorPlugin;
}

interface ManagedSession extends Providers {
  config: ConnectionConfig;
  adapter: AnyDatabaseAdapter;
  tunnel?: ActiveSshTunnel;
  state: ActiveConnectionState;
}

interface TestOptions {
  requestId?: string;
  report?: (step:ConnectionStep)=>void;
}

interface Opening extends TestOptions, Providers {
  controller: AbortController;
  step: ConnectionStep;
  config: ConnectionConfig;
  cancelled: boolean;
  adapter?: AnyDatabaseAdapter;
  tunnel?: ActiveSshTunnel;
}

const busy = '该连接正在建立或测试中';
const cancelled = '连接已取消，请重新连接。';

async function closeResources({ adapter, tunnel }: Pick<Opening, 'adapter' | 'tunnel'>) {
  try { await adapter?.disconnect(); } catch { /* Still close the tunnel. */ }
  try { await tunnel?.close(); } catch { /* Best effort after network failure. */ }
}

export class ConnectionRegistry {
  private readonly sessions = new Map<string, ManagedSession>();
  // Keep cancelled attempts until their own resources are closed. A retry may reuse the same ID.
  private readonly opening = new Set<Opening>();

  onTunnelLost?: (id: string, connectedAt?:string) => void;

  constructor(readonly plugins = new PluginHost()) {}

  requireIdle(pluginId: string) {
    if ([...this.sessions.values()].some(s => s.config.connectorId === pluginId || s.jump?.id === pluginId)
        || [...this.opening].some(task => task.config.connectorId === pluginId || task.jump?.id === pluginId)) {
      throw new Error('该连接器正在使用，请先断开相关连接或等待连接测试结束。');
    }
  }

  private checkProviders(task: Providers & {config: ConnectionConfig}) {
    this.plugins.connector(task.config);
    if (task.driver) this.plugins.requireCurrent(task.driver);
    if (task.jump) this.plugins.requireCurrent(task.jump);
  }

  /** An unavailable connector must not keep its SSH tunnel or live database sessions. */
  async disconnectUnavailable() {
    for (const task of this.opening) {
      try { this.checkProviders(task); }
      catch { this.abort(task); }
    }
    await Promise.all([...this.sessions].map(async ([id, session]) => {
      try { this.checkProviders(session); }
      catch { await this.closeSession(id); }
    }));
  }

  private abort(task: Opening) {
    task.cancelled = true;
    task.controller.abort();
  }

  cancelTest(requestId:string) {
    if (!requestId) return;
    for(const task of this.opening) if(task.requestId===requestId) this.abort(task);
  }

  private begin(config: ConnectionConfig, options?:TestOptions) {
    if ([...this.opening].some(task => !task.cancelled && task.config.id === config.id)) return;
    const task: Opening = { config: sessionConfig(config), cancelled:false, controller:new AbortController(), step:'plugin', ...options };
    this.opening.add(task);
    return task;
  }

  private assertActive(task: Opening) {
    if (task.cancelled) throw new Error(cancelled);
    if (task.tunnel?.failure) throw task.tunnel.failure;
    this.checkProviders(task);
  }

  // Isolate the long-lived tunnel callback from the decrypted login scope.
  private tunnelLost(task: Opening) {
    const id = task.config.id;
    return () => {
      const session = this.sessions.get(id);
      if (!session || !task.tunnel || session.tunnel !== task.tunnel) return;
      void this.closeSession(id);
      this.onTunnelLost?.(id, session.state.connectedAt);
    };
  }

  private async open(task: Opening, config: ConnectionConfig) {
    if (task.cancelled) throw new Error(cancelled);
    const progress = (stage: ConnectionStep) => {
      task.step = stage;
      task.report?.(stage);
    };
    progress('plugin');
    const plugin = task.driver = await this.plugins.authorize(task.config);
    this.assertActive(task);
    let effectiveHost = config.host || '127.0.0.1';
    let effectivePort = config.port || plugin.defaultPort;

    if (plugin.profile.transport !== 'file' && config.ssh?.enabled) {
      task.jump = this.plugins.tunnelProvider();
      const createSshTunnel = await this.plugins.authorizeTunnel(task.jump);
      this.assertActive(task);
      progress('ssh');
      task.tunnel = await createSshTunnel(
        jumpConfig(config.ssh),
        effectiveHost,
        effectivePort,
        config.connectionTimeoutMs || 15000,
        task.controller.signal,
        this.tunnelLost(task)
      );
      this.assertActive(task);
      effectiveHost = task.tunnel.localHost;
      effectivePort = task.tunnel.localPort;
    }

    const driver = this.plugins.load(plugin);
    progress('connect');
    const viaTunnel = Boolean(task.tunnel);
    const settings = driverConfig(config, plugin.profile, viaTunnel);
    try {
      task.adapter = driver.createAdapter(settings, effectiveHost, effectivePort, viaTunnel);
      if (task.adapter.kind !== plugin.profile.kind) throw new Error('连接器类型与签名清单不符');
      for (const name of ['sql.safe-mutations','sql.cancel-query','sql.manual-transaction','sql.stream-rows','sql.verified-append']) {
        const declared = plugin.profile.capabilities.includes(name);
        const capability = task.adapter.capabilities?.[name];
        const sessionOnly = name === 'sql.manual-transaction' || name === 'sql.verified-append';
        const available = sessionOnly || name === 'sql.stream-rows' ? typeof capability === 'function' : capability === true;
        if ((declared && plugin.profile.kind !== 'sql') ||
            (available && !declared) || (declared && !available && !(sessionOnly && settings.readOnly))) {
          throw Error(`连接器实际能力与签名清单不一致：${name}`);
        }
      }
    } catch (error) {
      if (!task.cancelled) reportPluginFailure('driver_failed',plugin);
      throw error;
    }
    await task.adapter.connect(task.controller.signal);
    this.assertActive(task);
    progress('ping');
    const { version, latencyMs } = await task.adapter.ping();
    return {
      adapter: task.adapter,
      serverVersion: safeServerVersion(version, config),
      latencyMs: Number.isFinite(latencyMs) && latencyMs >= 0 ? latencyMs : undefined,
    };
  }

  async testConnection(config: ConnectionConfig, options?:TestOptions): Promise<ConnectionTestResult> {
    const task = this.begin(config,options);
    if (!task) return { success: false, latencyMs: 0, message: busy };
    const start = performance.now();
    let result: ConnectionTestResult;
    try {
      const { serverVersion } = await this.open(task, config);
      this.assertActive(task);
      result = {
        success: true,
        latencyMs: Math.max(1, Math.round(performance.now() - start)),
        serverVersion,
        message: serverVersion ? `Connected successfully (${serverVersion})` : 'Connected successfully',
      };
    } catch (err) {
      result = {
        success: false,
        latencyMs: Math.round(performance.now() - start),
        ...connectionFailure(task.tunnel?.failure ?? err, task.step, config),
      };
    } finally {
      await closeResources(task);
      this.opening.delete(task);
    }
    return task.cancelled ? { success: false, latencyMs: result.latencyMs, message: cancelled } : result;
  }

  async connect(config: ConnectionConfig): Promise<ActiveConnectionState> {
    const task = this.begin(config);
    if (!task) return { connectionId: config.id, status: 'error', error: busy };

    try {
      if (this.sessions.has(config.id)) await this.closeSession(config.id);
      const { adapter, serverVersion, latencyMs } = await this.open(task, config);
      this.assertActive(task);
      const state: ActiveConnectionState = {
        connectionId: config.id,
        status: 'connected',
        serverVersion,
        latencyMs,
        sshActive: Boolean(task.tunnel),
        sslActive: Boolean(config.ssl?.enabled),
        connectedAt: new Date().toISOString(),
      };
      this.sessions.set(config.id, { config:task.config, driver:task.driver, jump:task.jump, adapter, tunnel: task.tunnel, state });
      return state;
    } catch (err) {
      await closeResources(task);
      const {message,diagnostic}=connectionFailure(task.tunnel?.failure ?? err,task.step,config);
      return {
        connectionId: config.id,
        status: task.cancelled ? 'disconnected' : 'error',
        error: task.cancelled ? cancelled : message + " " + diagnostic.hint,
        diagnostic: task.cancelled ? undefined : diagnostic,
      };
    } finally {
      this.opening.delete(task);
    }
  }

  private async closeSession(id: string) {
    const session = this.sessions.get(id);
    if (!session) return;
    this.sessions.delete(id);
    await closeResources(session);
  }

  async disconnect(id: string): Promise<void> {
    for (const task of this.opening) {
      if (task.config.id === id) this.abort(task);
    }
    await this.closeSession(id);
  }

  async disconnectAll(): Promise<void> {
    for (const task of this.opening) this.abort(task);
    await Promise.all([...this.sessions.keys()].map(id => this.closeSession(id)));
  }

  getStatuses(): Record<string, ActiveConnectionState> {
    const out: Record<string, ActiveConnectionState> = {};
    for (const [id, session] of this.sessions.entries()) {
      out[id] = session.state;
    }
    return out;
  }

  getSession(id: string): ManagedSession {
    const session = this.sessions.get(id);
    if (!session) {
      throw new Error('Database connection is not active. Please connect first.');
    }
    this.checkProviders(session);
    return session;
  }

  getSqlAdapter(id: string): SqlAdapter {
    const session = this.getSession(id);
    if (session.adapter.kind !== 'sql') {
      throw new Error(`Connection "${session.config.name}" is not a SQL database.`);
    }
    return session.adapter;
  }

  getMongoAdapter(id: string): MongoAdapter {
    const session = this.getSession(id);
    if (session.adapter.kind !== 'mongodb') {
      throw new Error(`Connection "${session.config.name}" is not a MongoDB database.`);
    }
    return session.adapter;
  }

  getRedisAdapter(id: string): RedisAdapter {
    const session = this.getSession(id);
    if (session.adapter.kind !== 'redis') {
      throw new Error(`Connection "${session.config.name}" is not a Redis connection.`);
    }
    return session.adapter;
  }

  getEsAdapter(id: string): EsAdapter {
    const session = this.getSession(id);
    if (session.adapter.kind !== 'elasticsearch') {
      throw new Error(`Connection "${session.config.name}" is not an Elasticsearch connection.`);
    }
    return session.adapter;
  }

  getSshAdapter(id: string): SshAdapter {
    const session = this.getSession(id);
    if (session.adapter.kind !== 'ssh') {
      throw new Error(`Connection "${session.config.name}" is not an SSH/SFTP connection.`);
    }
    return session.adapter;
  }
}

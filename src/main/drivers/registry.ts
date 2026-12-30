import {publishForward,type PublishedForward,type ForwardPolicy} from './sshForward';
import {forwardIssue} from '../../shared/utils/sshForward';
import {verifyProviders} from './virtualBrowser';
import { requireDriverValues } from '../../shared/utils/driverFields';
import { formActionFor, actionResponse } from './formActions';
import { connectDriver, type DesktopInput } from './driverInput';
import type { DriverActionRequest, DriverActionResponse } from '../../shared/types/connection';
import type {
  ActiveConnectionState,
  ConnectionConfig,
  ConnectionTestResult,
  ConnectionStep,
} from '../../shared/types/connection';
import { connectionFailure, networkFault, safeServerVersion } from './connectionDiagnosis';
import type {NetworkRoute} from '../../shared/types/connection';
import type {NetworkProbe,NetworkResult} from '../../shared/types/network';
import {sameRoute} from '../../shared/types/network';
import {NetworkPath,type SshProvider} from './networkPath';
import type {AppStore} from '../storage/appStore';
import {validateDraft} from '../storage/networkProfiles';
import { driverConfig, jumpConfig, sessionConfig, verifyDriverFiles } from './driverCredentials';
import { isDeepStrictEqual } from 'node:util';
import { PluginHost } from '../plugins/pluginHost';
import { SshPool } from './sshPool';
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
  tunnelSource?: string;
  route?:NetworkRoute;
  driver?: ConnectorPlugin;
  jump?: ConnectorPlugin;
}

interface ManagedSession extends Providers {
  config: ConnectionConfig;
  adapter: AnyDatabaseAdapter;
  tunnel?: ActiveSshTunnel;
  published?:PublishedForward;
  state: ActiveConnectionState;
}

interface TestOptions {
  requestId?: string;
  report?: (step:ConnectionStep)=>void;
}

interface Opening extends TestOptions, Providers {
  temporary?: boolean;
  controller: AbortController;
  step: ConnectionStep;
  config: ConnectionConfig;
  cancelled: boolean;
  adapter?: AnyDatabaseAdapter;
  tunnel?: ActiveSshTunnel;
  published?:PublishedForward;
}

const busy = '该连接正在建立或测试中';
const cancelled = '连接已取消，请重新连接。';

async function closeResources({ adapter, tunnel, published }: Pick<Opening, 'adapter' | 'tunnel' | 'published'>) {
  published?.stop();
  try { await adapter?.disconnect(); } catch { /* Still close the tunnel. */ }
  try { await tunnel?.close(); } catch { /* Best effort after network failure. */ }
}

export class ConnectionRegistry {
  private readonly sessions = new Map<string, ManagedSession>();
  // Keep cancelled attempts until their own resources are closed. A retry may reuse the same ID.
  private readonly opening = new Set<Opening>();
  private readonly tunnels = new SshPool();

  onTunnelLost?: (id: string, connectedAt?:string) => void;
  onSessionClosed?: (id: string) => void;
  onSessionEvent?: (action:'opened'|'failed'|'lost'|'closed',session?:object)=>void;
  private readonly closeListeners = new Set<(id: string) => void>();

  subscribeSessionClosed(listener: (id: string) => void) {
    this.closeListeners.add(listener);
    return () => { this.closeListeners.delete(listener); };
  }

  constructor(readonly plugins = new PluginHost()) {}

  network?:Pick<AppStore,'openNetworkRoute'>;
  private readonly probes=new Set<{path:NetworkRoute|undefined;controller:AbortController;provider?:ConnectorPlugin}>();

  requireNetworkIdle(id:string){
    const uses=(route?:NetworkRoute)=>Array.isArray(route) && route.some(r=>r.id===id);
    if([...this.opening,...this.sessions.values()].some(s=>uses(s.route)) || [...this.probes].some(p=>uses(p.path)))
      throw Error('此网络配置正在使用，请先断开相关连接并等待测试结束。');
  }

  private route(route:NetworkRoute|undefined,env:ConnectionConfig['env']){
    if(route===undefined)return [];
    if(!this.network)throw Error('未配置网络路由。');
    return this.network.openNetworkRoute(route,env);
  }

  async probeNetwork(request:NetworkProbe,controller:AbortController):Promise<NetworkResult>{
    const job:{path:NetworkRoute|undefined;controller:AbortController;provider?:ConnectorPlugin}={path:request?.prefix,controller};
    this.probes.add(job);
    try{
      const {draft,prefix,target}=request;
      validateDraft(draft,true);
      const hops=this.route(prefix,draft.env);
      if(draft.replace && hops.some(h=>h.id===draft.replace?.id))throw Error('网络路径不能重复。');
      let ssh:SshProvider|undefined;
      if(draft.kind==='ssh'||hops.some(p=>p.kind==='ssh')){
        const plugin=job.provider=this.plugins.tunnelProvider();
        ssh={plugin,...await this.plugins.authorizeTunnel(plugin)};
        this.plugins.requireCurrent(plugin);
        if(!ssh.createSshHub)return {success:false,message:'请安装支持共享跳板机的 SSH 连接器。'};
      }
      controller.signal.throwIfAborted();
      const path=new NetworkPath(this.tunnels,hops,draft.env,10000,ssh);
      await path.probe(draft,target,controller.signal);
      controller.signal.throwIfAborted();
      if(ssh)this.plugins.requireCurrent(ssh.plugin);
      return {success:true,message:draft.kind==='ssh'?'SSH 身份与登录验证通过。':
        draft.kind==='http-tunnel'?'HTTP 隧道已连通获准目标。':'代理已连通测试目标。'};
    }catch(error){
      if(controller.signal.aborted)return {success:false,message:'已取消网络测试。'};
      const {code,fingerprint}=(error??{}) as {code?:string;fingerprint?:string};
      if(request?.draft?.kind==='ssh' && !request.draft.fingerprint && code==='SSH_TRUST_REQUIRED' &&
        typeof fingerprint==='string' && /^SHA256:[a-zA-Z0-9+/]{43}$/.test(fingerprint))
        return {success:false,message:'请向管理员核对以下主机指纹。当前未发送登录凭据。',fingerprint};
      return {success:false,message:networkFault(code)??'网络验证未完成，请核对输入、前置路由及连接器。'};
    }finally{this.probes.delete(job);}
  }

  requireIdle(pluginId: string) {
    if ([...this.probes].some(job=>job.provider?.id===pluginId) ||
        [...this.sessions.values()].some(s => s.config.connectorId === pluginId || s.jump?.id === pluginId)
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
    for (const job of this.probes) {
      try { if(job.provider)this.plugins.requireCurrent(job.provider); }
      catch {job.controller.abort();}
    }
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
    task.tunnelSource = config.ssh.sharedFrom || (config.ssh.share ? config.id : undefined);
    task.route=structuredClone(config.route);
    this.opening.add(task);
    return task;
  }

  private assertActive(task: Opening) {
    if (task.cancelled) throw new Error(cancelled);
    if (task.tunnel?.failure) throw task.tunnel.failure;
    if (task.published?.failure) throw task.published.failure;
    this.checkProviders(task);
  }

  // Isolate the long-lived tunnel callback from the decrypted login scope.
  private tunnelLost(task: Opening) {
    const id = task.config.id;
    return () => {
      if (task.temporary) {
        this.abort(task);
        return;
      }
      const session = this.sessions.get(id);
      if (!session || !task.tunnel || session.tunnel !== task.tunnel) return;
      void this.closeSession(id,true);
      this.onTunnelLost?.(id, session.state.connectedAt);
    };
  }

  private async prepare(task:Opening,config:ConnectionConfig,allowMissing=false,check:()=>void=()=>{}) {
    if (task.cancelled) throw new Error(cancelled);
    const progress = (stage: ConnectionStep) => {
      task.step = stage;
      task.report?.(stage);
    };
    progress('plugin');
    const plugin = task.driver = await this.plugins.authorize(task.config);
    if(forwardIssue(config,plugin.profile.transport==='file'))throw Object.assign(Error(),{code:'SSH_LISTENER'});
    check();
    requireDriverValues(plugin.profile.fields,config,allowMissing);
    if(plugin.profile.fields?.some(f=>f.type==='file')) {
      this.assertActive(task);
      await verifyDriverFiles(config,plugin.profile);
    }
    this.assertActive(task);
    check();
    let effectiveHost = config.host || '127.0.0.1';
    let effectivePort = config.port || plugin.defaultPort;

    if (task.tunnelSource && (plugin.profile.transport === 'file' || !config.ssh.enabled)) {
      throw Error('当前连接不能使用共享跳板机。');
    }
    if (config.route!==undefined && plugin.profile.transport==='file')throw Error('文件连接不支持网络路由。');
    if (config.route!==undefined || (plugin.profile.transport!=='file' && config.ssh.enabled)) {
      if(config.route!==undefined)progress('route');
      if(config.route && plugin.profile.kind==='mongodb' && config.uri)throw Error('网络路由不能使用 MongoDB URI。');
      const hops=this.route(config.route,config.env);
      let ssh:SshProvider|undefined;
      if(config.ssh.enabled || hops.some(h=>h.kind==='ssh')){
        if(config.route!==undefined)progress('plugin');
        task.jump=this.plugins.tunnelProvider();
        ssh={plugin:task.jump,...await this.plugins.authorizeTunnel(task.jump)};
        this.assertActive(task);
        check();
        if((task.tunnelSource || hops.some(h=>h.kind==='ssh')) && !ssh.createSshHub)
          throw Error('请安装支持共享跳板机的 SSH 连接器。');
      }
      progress(config.ssh.enabled?'ssh':'route');
      const path=new NetworkPath(this.tunnels,hops,config.env,config.connectionTimeoutMs||15000,ssh);
      task.tunnel=await path.open({host:effectiveHost,port:effectivePort},jumpConfig(config.ssh),
        task.tunnelSource,task.controller.signal,this.tunnelLost(task));
      this.assertActive(task);
      if(!task.tunnel)throw Error('未能建立指定的网络路由。');
      effectiveHost=task.tunnel.localHost;
      effectivePort=task.tunnel.localPort;
    }

    check();
    const driver = this.plugins.load(plugin);
    progress('connect');
    const viaTunnel = Boolean(task.tunnel);
    const settings = driverConfig(config,plugin.profile,viaTunnel,allowMissing);
    return {plugin,driver,settings,effectiveHost,effectivePort,viaTunnel,progress};
  }

  private async open(task: Opening, config: ConnectionConfig, input?:DesktopInput, intent:'test'|'connect'='connect') {
    const {plugin,driver,settings,effectiveHost,effectivePort,viaTunnel,progress}=await this.prepare(task,config);
    this.assertActive(task);
    try {
      const candidate = driver.createAdapter(settings, effectiveHost, effectivePort, viaTunnel);
      if (task.temporary && [...this.sessions.values()].some(s => s.adapter === candidate)) {
        throw Error('临时写入需要独立连接。');
      }
      task.adapter = candidate;
      if (task.adapter.kind !== plugin.profile.kind) throw new Error('连接器类型与签名清单不符');
      const files=plugin.profile.filesystems?.filter(f=>f.scope==='connection');
      verifyProviders(files?.length?files:undefined,task.adapter.filesystems);
      for (const name of ['sql.safe-mutations','sql.cancel-query','sql.manual-transaction','sql.stream-rows','sql.committed-stream','sql.verified-append','sql.verified-merge','sql.verified-delete','sql.verified-replace','sql.verified-batch','sql.schema-cycle','sql.bound-query','sql.schema-session','sql.schema-create','sql.catalog-search','sql.routines']) {
        const declared = plugin.profile.capabilities.includes(name);
        const capability = task.adapter.capabilities?.[name];
        const sessionOnly = name === 'sql.manual-transaction' || name === 'sql.verified-append' || name === 'sql.verified-merge' ||
          name === 'sql.verified-delete' || name === 'sql.verified-replace' || name === 'sql.verified-batch' || name === 'sql.schema-cycle';
        const callable = sessionOnly || ['sql.stream-rows','sql.bound-query','sql.schema-session','sql.schema-create','sql.catalog-search','sql.routines'].includes(name);
        const available = callable ? typeof capability === 'function' : capability === true;
        if ((declared && plugin.profile.kind !== 'sql') ||
            (available && !declared) || (declared && !available && !(sessionOnly && settings.readOnly))) {
          throw Error(`连接器实际能力与签名清单不一致：${name}`);
        }
      }
    } catch (error) {
      if (!task.cancelled) reportPluginFailure('driver_failed',plugin);
      throw error;
    }
    const prompted=await connectDriver(task.adapter,task.controller,plugin,config,intent,input,()=>this.assertActive(task));
    this.assertActive(task);
    progress('ping');
    const { version, latencyMs } = await task.adapter.ping();
    return {
      adapter: task.adapter,
      serverVersion: prompted?undefined:safeServerVersion(version, config),
      latencyMs: Number.isFinite(latencyMs) && latencyMs >= 0 ? latencyMs : undefined,
    };
  }

  async runFormAction(config:ConnectionConfig,request:DriverActionRequest,signal:AbortSignal,
    check:()=>void):Promise<DriverActionResponse> {
    const task=this.begin(config);
    if(!task)return {success:false,message:busy};
    task.temporary=true;
    const abort=()=>this.abort(task);
    let timer:ReturnType<typeof setTimeout>|undefined;
    let expired=false;
    let rejectAbort:()=>void=()=>{};
    const release=async()=>{
      const tunnel=task.tunnel;
      task.tunnel=undefined;
      if(tunnel)await closeResources({tunnel});
    };
    try {
      signal.throwIfAborted();
      check();
      const provider=this.plugins.connector(task.config);
      const action=formActionFor(provider,request);
      const limit=action.timeoutMs??15000;
      const deadline=performance.now()+limit;
      const verify=()=>{
        if(performance.now()>=deadline){expired=true;abort();}
        this.assertActive(task);
        check();
        if(task.driver && !isDeepStrictEqual(task.driver,provider))throw Error('连接器已变化。');
      };
      const stopped=new Promise<never>((_,reject)=>{rejectAbort=()=>reject(Error(cancelled));});
      task.controller.signal.addEventListener('abort',rejectAbort,{once:true});
      signal.addEventListener('abort',abort,{once:true});
      timer=setTimeout(()=>{expired=true;abort();},limit);
      const work=async()=>{
        try {
          const setup=await this.prepare(task,config,action.requiresValidForm===false,verify);
          verify();
          const run=setup.driver.runFormAction;
          if(typeof run!=='function')throw Error('缺少连接器表单操作入口。');
          const reply=await run({id:action.id,mode:request.mode,config:setup.settings,host:setup.effectiveHost,
            port:setup.effectivePort,tunneled:setup.viaTunnel},task.controller.signal);
          verify();
          return actionResponse(reply,action,provider.profile,config);
        } finally {
          // A tunnel can resolve after cancellation even if the connector ignored the abort signal.
          await release();
        }
      };
      const result=await Promise.race([work(),stopped]);
      verify();
      return result;
    } catch {
      return {success:false,message:expired?'连接器操作超时，未应用参数。':
        task.cancelled || signal.aborted?'已取消连接器操作。':'连接器操作未完成，请核对参数或重新打开连接。'};
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort',abort);
      task.controller.signal.removeEventListener('abort',rejectAbort);
      if(task.cancelled)void release();
      this.opening.delete(task);
    }
  }

  async testConnection(config: ConnectionConfig, options?:TestOptions & {input?:DesktopInput}): Promise<ConnectionTestResult> {
    const {input,...job}=options??{};
    const task = this.begin(config,job);
    if (!task) return { success: false, latencyMs: 0, message: busy };
    const start = performance.now();
    let result: ConnectionTestResult;
    try {
      const { serverVersion } = await this.open(task, config,input,'test');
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

  // A single editor operation owns this adapter. Never register it as an active session.
  async withTemporarySql<T>(base: ManagedSession, config: ConnectionConfig, signal: AbortSignal,
    work: (adapter: SqlAdapter, signal: AbortSignal) => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    if (this.getSession(config.id) !== base || config.readOnly !== true || base.adapter.kind !== 'sql' ||
        (config.type !== 'mysql' && config.type !== 'postgresql') ||
        !isDeepStrictEqual(sessionConfig(config), base.config) || !sameRoute(config.route,base.route) ||
        !!base.tunnel !== !!(config.ssh.enabled || config.route)) {
      throw Error('只读连接已变化，请重新连接。');
    }
    const login = { ...config, readOnly: false };
    const task = this.begin(login);
    if (!task) throw Error(busy);
    task.temporary = true;
    const stop = () => this.abort(task);
    signal.addEventListener('abort', stop, { once: true });
    try {
      if (task.tunnelSource !== base.tunnelSource) throw Error('跳板机已变化。');
      const { adapter } = await this.open(task, login);
      this.assertActive(task);
      if (this.getSession(config.id) !== base || adapter.kind !== 'sql' ||
          typeof adapter.capabilities?.['sql.manual-transaction'] !== 'function') {
        throw Error('临时事务会话不可用。');
      }
      return await work(adapter, task.controller.signal);
    } finally {
      signal.removeEventListener('abort', stop);
      await closeResources(task);
      this.opening.delete(task);
    }
  }

  async connect(config: ConnectionConfig,input?:DesktopInput,policy?:ForwardPolicy): Promise<ActiveConnectionState> {
    const task = this.begin(config);
    if (!task) return { connectionId: config.id, status: 'error', error: busy };

    try {
      if (this.sessions.has(config.id)) await this.closeSession(config.id);
      const { adapter, serverVersion, latencyMs } = await this.open(task, config,input);
      this.assertActive(task);
      if(config.sshForward&&policy!=='internal'){
        if(!task.tunnel||!config.ssh.hostFingerprint)throw Object.assign(Error(),{code:'SSH_LISTENER'});
        const id=task.config.id,tunnel=task.tunnel;
        task.published=await publishForward(config.sshForward,tunnel,task.controller.signal,
          ()=>this.sessions.get(id)?.tunnel===tunnel,this.tunnelLost(task),policy);
      }
      this.assertActive(task);
      const state: ActiveConnectionState = {
        connectionId: config.id,
        status: 'connected',
        serverVersion,
        latencyMs,
        sshActive: Boolean(task.jump),
        sshForward:task.published?.endpoint,
        networkLayers: Array.isArray(task.route)?task.route.length+Number(config.ssh.enabled):undefined,
        sslActive: Boolean(config.ssl?.enabled),
        connectedAt: new Date().toISOString(),
      };
      this.sessions.set(config.id, { config:task.config, driver:task.driver, jump:task.jump, adapter,
        route:task.route, tunnelSource:task.tunnelSource, tunnel:task.tunnel, published:task.published, state });
      this.onSessionEvent?.('opened',state);
      return state;
    } catch (err) {
      await closeResources(task);
      if(!task.cancelled)this.onSessionEvent?.('failed');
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

  private async closeSession(id: string,lost=false) {
    const session = this.sessions.get(id);
    if (!session) return;
    this.sessions.delete(id);
    session.published?.stop();
    if(lost)this.onSessionEvent?.('lost',session.state);
    this.onSessionEvent?.('closed',session.state);
    for (const listener of this.closeListeners) {
      try { listener(id); } catch { /* Always finish disconnecting the remaining resources. */ }
    }
    this.onSessionClosed?.(id);
    await closeResources(session);
  }

  async disconnect(id: string): Promise<void> {
    for (const task of this.opening) {
      if (task.config.id === id) this.abort(task);
    }
    await this.closeSession(id);
  }

  requireTunnelSourceIdle(source:string) {
    const dependent = (entry:Opening|ManagedSession)=> entry.config.id !== source && entry.tunnelSource === source;
    if ([...this.sessions.values()].some(dependent) || [...this.opening].some(dependent)) {
      throw Error('其他连接正在使用此共享跳板机，请先断开相关连接或等待测试完成。');
    }
  }

  async invalidateTunnelSource(source: string): Promise<void> {
    for (const task of this.opening) {
      if (task.config.id === source || task.tunnelSource === source) this.abort(task);
    }
    await Promise.all([...this.sessions].map(async ([id, session]) => {
      if (id !== source && session.tunnelSource !== source) return;
      const closing = this.closeSession(id,id!==source);
      if (id !== source) this.onTunnelLost?.(id,session.state.connectedAt);
      await closing;
    }));
  }

  async disconnectAll(): Promise<void> {
    for(const job of this.probes)job.controller.abort();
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

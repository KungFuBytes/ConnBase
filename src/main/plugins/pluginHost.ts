import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { requireAppVersion } from '../../shared/utils/pluginCompatibility';
import { loadDriver, loadFilesystem } from './drivers';
import { toolRevision } from '../../shared/utils/binlogAnalysis';
import { reportPluginFailure } from '../diagnostics/capture';
import { connectorFor, enabledConnectors, pluginCatalog, type ConnectorPlugin } from '../../shared/plugins/catalog';
import type { ConnectionConfig } from '../../shared/types/connection';
import type { LocalTool } from '../../shared/types/localTools';

interface InstalledPlugins {
  list(): LocalTool[];
  driverSource(tool: LocalTool): Buffer;
}

/** All entry points, including AI and CLI, require a matching installed connector. */
export class PluginHost {
  private installed?: InstalledPlugins;
  private readonly fileViews=new Set<(id:string)=>void>();

  subscribeFileRevocation(listener:(id:string)=>void){
    this.fileViews.add(listener);
    return ()=>this.fileViews.delete(listener);
  }

  invalidateFiles(id:string){
    for(const stop of this.fileViews)stop(id);
  }

  /** Verify the signed metadata before prompting, but never evaluate driver code until consent. */
  independentFiles(id:string,revision:string,providerId:string){
    const plugin=pluginCatalog(this.installed?.list()).find(p=>p.id===id);
    const unavailable='独立文件服务不可用，请重新打开。';
    if(plugin?.kind!=='connector'||!plugin.available)throw Error(unavailable);
    const definition=plugin.profile.filesystems?.find(p=>p.scope==='standalone' && p.id===providerId);
    if(!definition)throw Error(unavailable);
    const current=()=>{
      const item=this.requireCurrent(plugin);
      if(toolRevision(item)!==revision || !isDeepStrictEqual(item.connector?.profile,plugin.profile))throw Error(unavailable);
      return item;
    };
    const item=current();
    const approvedHash=createHash('sha256').update(this.installed!.driverSource(item)).digest('hex');
    return {
      driver:plugin,definition,check:current,
      activate:async(signal:AbortSignal)=>{
        signal.throwIfAborted();
        const source=this.installed!.driverSource(current());
        if(createHash('sha256').update(source).digest('hex')!==approvedHash)throw Error(unavailable);
        try{
          const create=loadFilesystem(source,plugin.profile.transport==='standalone');
          const provider=create({providerId},signal);
          if(provider && typeof (provider as {then?:unknown}).then==='function'){
            void Promise.resolve(provider).catch(()=>{});
            throw Error(unavailable);
          }
          return {provider};
        }catch{
          reportPluginFailure('driver_failed',item);
          throw Error('独立文件服务启动失败，请检查插件。');
        }
      },
    };
  }

  attach(installed: InstalledPlugins) {
    if (this.installed) throw new Error('插件目录已初始化');
    this.installed = installed;
  }

  connector(config: ConnectionConfig): ConnectorPlugin {
    const connector = connectorFor(pluginCatalog(this.installed?.list()), config);
    if (!connector) throw new Error('连接器未安装、已移除或来源不匹配，请导入对应插件并在编辑连接中选择。');
    if (!connector.available) throw new Error((connector.reason || '连接器不可用') + '，请在扩展中心检查连接器。');
    return connector;
  }

  /** Check the signed archive before trusting an index to classify a new credential. */
  formFields(config:ConnectionConfig) {
    const plugin=this.connector(config);
    if(plugin.profile.fields || plugin.profile.actions)this.installed!.driverSource(this.requireCurrent(plugin));
    return plugin.profile.fields;
  }

  tunnelProvider(): ConnectorPlugin {
    const providers = enabledConnectors(pluginCatalog(this.installed?.list()))
      .filter(p => p.profile.capabilities.includes('ssh.tunnel') && p.profile.kind === 'ssh');
    if (!providers.length) throw new Error('尚未安装或启用 SSH 隧道连接器');
    if (providers.length !== 1) throw new Error('请只启用一个提供 SSH 隧道的连接器');
    return providers[0];
  }

  requireCurrent(plugin: ConnectorPlugin): LocalTool {
    const current = this.installed?.list().find(p=>p.id===plugin.id);
    if (!current?.connector || current.version !== plugin.version ||
        current.connector.driver !== plugin.driver || !current.enabled) {
      throw new Error('连接器已不可用或版本已变化，请重新连接。');
    }
    requireAppVersion(current.minAppVersion);
    return current;
  }

  load(plugin: ConnectorPlugin) {
    const item = this.requireCurrent(plugin);
    try { return loadDriver(this.installed!.driverSource(item),plugin.profile.filesystems?.some(f=>f.scope==='standalone')); }
    catch (error) {
      reportPluginFailure('driver_failed',item);
      throw error;
    }
  }

  async authorizeTunnel(plugin: ConnectorPlugin) {
    const {createSshTunnel:factory, createSshHub} = this.load(plugin);
    const shared = plugin.profile.capabilities.includes('ssh.shared-tunnel');
    if (shared && typeof createSshHub !== 'function') {
      reportPluginFailure('driver_failed',plugin);
      throw new Error('连接器实际能力与签名清单不一致：ssh.shared-tunnel');
    }
    if (typeof factory !== 'function') {
      reportPluginFailure('driver_failed',plugin);
      throw new Error('连接器未提供 SSH 隧道');
    }
    return {createSshTunnel:factory, createSshHub:shared ? createSshHub : undefined};
  }

  async authorize(config: ConnectionConfig): Promise<ConnectorPlugin> {
    return this.connector(config);
  }
}

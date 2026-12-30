import type {ActiveSshTunnel,CreateSshHub,CreateSshTunnel,SSHConfig,SshHub} from '../../../sdk/driver';
import type {ConnectorPlugin} from '../../shared/plugins/catalog';
import type {EnvTag} from '../../shared/types/connection';
import {allowedHop,type NetworkLogin} from '../../shared/types/network';
import {validEndpoint,type RouteHop} from '../storage/networkProfiles';
import {connectProxy,proxyForward,type Endpoint} from './proxyTransport';
import {SshPool} from './sshPool';

export interface SshProvider {
  plugin:ConnectorPlugin;
  createSshTunnel:CreateSshTunnel;
  createSshHub?:CreateSshHub;
}

function sshLogin(p:NetworkLogin):SSHConfig{
  if(p.kind!=='ssh'||(p.auth!=='password'&&p.auth!=='privateKey'))throw Error('无效的 SSH 登录配置。');
  return {enabled:true,host:p.host,port:p.port,authMethod:p.auth,username:p.username,
    hostFingerprint:p.fingerprint,password:p.password,privateKey:p.privateKey,passphrase:p.passphrase};
}
function address(up:ActiveSshTunnel|undefined,actual:Endpoint):Endpoint{
  return up?{host:up.localHost,port:up.localPort}:{host:actual.host,port:actual.port};
}

function chain(tunnel:ActiveSshTunnel,up?:ActiveSshTunnel):ActiveSshTunnel{
  if(!up)return tunnel;
  let closing:Promise<void>|undefined;
  return {
    localHost:tunnel.localHost,localPort:tunnel.localPort,
    get failure(){return up.failure??tunnel.failure;},
    close(){return closing??=tunnel.close().finally(()=>up.close());},
  };
}

/** Each layer sees the next destination only. The connection's own SSH jump, if enabled, is last. */
export class NetworkPath {
  constructor(private readonly pool:SshPool,private readonly hops:RouteHop[],private readonly env:EnvTag,
    private readonly timeout:number,private readonly ssh?:SshProvider){
    if(hops.some((hop,index)=>!allowedHop(hop.kind,index)))throw Error('HTTP 隧道只能用作第一跳。');
  }

  private async hub(count:number,login:SSHConfig,timeout:number,signal:AbortSignal):Promise<SshHub>{
    const create=this.ssh?.createSshHub;
    if(!create)throw Error('请安装支持共享跳板机的 SSH 连接器。');
    let hub:SshHub|undefined;
    const up=await this.link(count,login,signal,()=>hub?.close());
    try{
      signal.throwIfAborted();
      const connected=hub=await create({...login,...address(up,login)},timeout,signal);
      signal.throwIfAborted();
      if(up?.failure)throw up.failure;
      if(!up)return connected;
      return {
        get failure(){return up.failure??connected.failure;},
        forward:(...args)=>connected.forward(...args),
        close(){try{connected.close();}finally{void up.close().catch(()=>{});}},
      };
    }catch(error){
      hub?.close();
      await up?.close();
      throw up?.failure??error;
    }
  }

  private shared(count:number,owner:string,login:SSHConfig,target:Endpoint,signal:AbortSignal,lost:()=>void){
    if(!this.ssh?.createSshHub)throw Error('请安装支持共享跳板机的 SSH 连接器。');
    // The local port changes for every forward. Cache by the actual route and grant revisions instead.
    const identity=JSON.stringify([owner,this.hops.slice(0,count).map(p=>[p.id,p.revision])]);
    return this.pool.open((config,ms,sharedSignal)=>this.hub(count,config,ms,sharedSignal),
      this.ssh.plugin,identity,this.env,login,target.host,target.port,this.timeout,signal,lost);
  }

  private async link(count:number,target:Endpoint,signal:AbortSignal,lost:()=>void):Promise<ActiveSshTunnel|undefined>{
    signal.throwIfAborted();
    if(!count)return;
    const hop=this.hops[count-1];
    if(hop.kind==='ssh')return this.shared(count-1,JSON.stringify([hop.id,hop.revision]),sshLogin(hop),target,signal,lost);
    const up=await this.link(count-1,hop,signal,lost);
    try{
      const relay=await proxyForward({...hop,...address(up,hop)},target,this.timeout,signal,lost);
      return chain(relay,up);
    }catch(error){
      await up?.close();
      throw up?.failure??error;
    }
  }

  async open(target:Endpoint,jump:SSHConfig,owner:string|undefined,signal:AbortSignal,lost:()=>void){
    if(this.hops.length && !validEndpoint(target.host,target.port))throw Error('网络路由目标无效。');
    const count=this.hops.length;
    if(!jump.enabled)return this.link(count,target,signal,lost);
    if(owner)return this.shared(count,'connection:'+owner,jump,target,signal,lost);
    if(!this.ssh)throw Error('未安装 SSH 隧道连接器。');
    const up=await this.link(count,jump,signal,lost);
    try{
      signal.throwIfAborted();
      const tunnel=await this.ssh.createSshTunnel({...jump,...address(up,jump)},target.host,target.port,this.timeout,signal,lost);
      return chain(tunnel,up);
    }catch(error){
      await up?.close();
      throw up?.failure??error;
    }
  }

  /** Test a pending profile over the selected prefix, without using the database login. */
  async probe(login:NetworkLogin,target:Endpoint|undefined,signal:AbortSignal){
    if(!allowedHop(login.kind,this.hops.length))throw Error('HTTP 隧道只能用作第一跳。');
    if(login.kind==='ssh'){
      const hub=await this.hub(this.hops.length,sshLogin(login),this.timeout,signal);
      hub.close();
      return;
    }
    if(!target || !validEndpoint(target.host,target.port))throw Error('请指定测试目标。');
    const up=await this.link(this.hops.length,login,signal,()=>{});
    try{
      const socket=await connectProxy({...login,...address(up,login)},target,this.timeout,signal);
      socket.destroy();
    }catch(error){
      throw up?.failure??error;
    }finally{await up?.close();}
  }
}

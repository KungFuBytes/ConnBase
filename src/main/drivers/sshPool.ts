import {createHmac, randomBytes} from 'node:crypto';
import {open} from 'node:fs/promises';
import type {ActiveSshTunnel, CreateSshHub, SSHConfig, SshHub} from '../../../sdk/driver';
import type {ConnectorPlugin} from '../../shared/plugins/catalog';

interface LeaseGroup {
  controller: AbortController;
  ready: Promise<SshHub>;
  hub?: SshHub;
  users: number;
}

async function resolveKey(ssh:SSHConfig) {
  if (ssh.authMethod!=='privateKey' || ssh.privateKey?.trim()) return ssh;
  try {
    const handle=await open(ssh.privateKeyPath || '','r');
    try {
      const stat=await handle.stat();
      if (!stat.isFile() || !stat.size || stat.size>1024*1024) throw Error();
      const bytes=Buffer.alloc(stat.size+1);
      const {bytesRead}=await handle.read(bytes,0,bytes.length,0);
      if (bytesRead!==stat.size) throw Error();
      const privateKey=new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,bytesRead));
      if (!privateKey.trim()) throw Error();
      return {...ssh,privateKeyPath:undefined,privateKey};
    } finally {await handle.close();}
  } catch {throw Object.assign(Error('SSH_KEY'),{code:'SSH_KEY'});}
}

// One pool per unlocked desktop registry. Never use a password, path or fingerprint as a cache key.
export class SshPool {
  private readonly salt = randomBytes(32);
  private readonly groups = new Map<string, LeaseGroup>();

  async open(factory:CreateSshHub, provider:ConnectorPlugin, owner:string, env:string, ssh:SSHConfig,
    host:string, port:number, timeout:number, signal:AbortSignal, lost:()=>void):Promise<ActiveSshTunnel> {
    signal.throwIfAborted();
    if (!owner || !ssh.hostFingerprint) throw Error('共享跳板机必须先核对主机指纹。');
    if (ssh.authMethod==='privateKey') ssh=await resolveKey(ssh);
    signal.throwIfAborted();
    // Changing either the authorized plugin or the selected login must create a new transport.
    const key = createHmac('sha256',this.salt).update(JSON.stringify([provider,owner,env,ssh])).digest('hex');
    const current = this.groups.get(key);
    const group = current && !current.hub?.failure ? current : this.start(key,factory,ssh,timeout);
    group.users++;
    const release = this.releaser(key,group);
    let abort: (()=>void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // A caller may cancel or time out while a different database still needs this handshake.
      const hub = await Promise.race([group.ready, new Promise<never>((_, reject)=>{
        abort=()=>reject(signal.reason);
        signal.addEventListener('abort',abort,{once:true});
        timer=setTimeout(()=>reject(Object.assign(Error('SSH_TIMEOUT'),{code:'SSH_TIMEOUT'})),timeout);
      })]);
      signal.throwIfAborted();
      const channel = await hub.forward(host,port,timeout,signal,lost);
      return this.lease(channel,release);
    } catch (error) {
      release();
      throw error;
    } finally {
      if (abort) signal.removeEventListener('abort',abort);
      clearTimeout(timer);
    }
  }

  private start(key:string, factory:CreateSshHub, ssh:SSHConfig, timeout:number) {
    const controller = new AbortController();
    const group:LeaseGroup = {controller, users:0, ready:factory(ssh,timeout,controller.signal)};
    this.groups.set(key,group);
    group.ready.then(hub=>{
      group.hub=hub;
      if (controller.signal.aborted) hub.close();
    },()=>{ if (this.groups.get(key)===group) this.groups.delete(key); });
    return group;
  }

  private releaser(key:string, group:LeaseGroup) {
    let done=false;
    return () => {
      if (done) return;
      done=true;
      if (--group.users) return;
      if (this.groups.get(key)===group) this.groups.delete(key);
      if (group.hub) group.hub.close();
      else group.controller.abort();
    };
  }

  private lease(channel:ActiveSshTunnel, release:()=>void):ActiveSshTunnel {
    return {
      localHost:channel.localHost, localPort:channel.localPort,
      get failure() {return channel.failure;},
      async close() {try {await channel.close();} finally {release();}},
    };
  }
}

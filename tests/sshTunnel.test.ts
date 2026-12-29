import { describe,expect,it,vi } from 'vitest';
import { createRequire } from 'node:module';
import { createConnection,createServer, type AddressInfo, type Socket } from 'node:net';
import { once } from 'node:events';
import { ConnectionRegistry } from '../src/main/drivers/registry';
import { attachTestDriver } from './fixtures/connector';
import type { ConnectionConfig } from '../src/shared/types/connection';
// @ts-ignore fixture is also used by the packaged Electron check.
import { startJumpHost } from './fixtures/jumpHost.mjs';
const { startBinlogServer }=createRequire(import.meta.url)('./fixtures/mysql-binlog.cjs');

async function fixture(rejectForward=false){
  const db=await startBinlogServer();
  const jump=await startJumpHost(db.port,{rejectForward});
  const registry=new ConnectionRegistry();
  const config:ConnectionConfig={id:'mysqlssh',type:'mysql',env:'dev',name:'db',host:'mysql.internal.test',port:3306,
    ...attachTestDriver(registry,'mysql',true),ssh:{...jump.config},connectionTimeoutMs:3000,
    ssl:{enabled:false,rejectUnauthorized:true},createdAt:'',updatedAt:''};
  return {jump,registry,config,async close(){await registry.disconnectAll();await jump.close();await db.close();}};
}

describe('SSH 跳板机主机核对与转发',()=>{
  it('只给正式会话固定端口，测试和后台工作不抢占，端口冲突不回退',async()=>{
    const {jump,registry,config,close}=await fixture();
    const held=createServer(socket=>socket.destroy());
    const release=async()=>{if(held.listening)await new Promise<void>(done=>held.close(()=>done()));};
    const bind=async(port:number)=>{
      held.listen(port,'127.0.0.1');
      await once(held,'listening');
      return (held.address() as AddressInfo).port;
    };
    const clients:Socket[]=[];
    try{
      const port=await bind(0);
      config.ssh.hostFingerprint=jump.fingerprint;
      config.sshForward={port};
      expect((await registry.testConnection(config)).success).toBe(true);
      expect(await registry.connect(config,undefined,'internal')).toMatchObject({status:'connected'});
      expect(registry.getStatuses()[config.id].sshForward).toBeUndefined();
      await registry.disconnect(config.id);
      expect(await registry.connect(config)).toMatchObject({status:'error',diagnostic:{stage:'forward',code:'SSH_PORT_BUSY'}});
      expect(registry.getStatuses()).toEqual({});
      await release();
      expect(await registry.connect(config)).toMatchObject({status:'connected',sshForward:{port}});
      const external=createConnection(port,'127.0.0.1');
      clients.push(external);
      const [greeting]=await once(external,'data');
      expect(greeting[4]).toBe(10);
      const ended=once(external,'close');
      await registry.disconnect(config.id);
      await ended;
      expect(await bind(port)).toBe(port);
      await release();
      expect((await registry.connect(config)).status).toBe('connected');
      jump.drop();
      await vi.waitFor(()=>expect(registry.getStatuses()).toEqual({}),{timeout:3000});
      expect(await bind(port)).toBe(port);
    }finally{for(const s of clients)s.destroy();await release();await close();}
  },20000);

  it('拒绝非法端口、借用跳板机时的固定端口、未授权局域网和本机目标',async()=>{
    const {jump,registry,config,close}=await fixture();
    try{
      config.ssh.hostFingerprint=jump.fingerprint;
      for(const item of [
        {...config,sshForward:{port:0}},
        {...config,sshForward:{port:65536}},
        {...config,sshForward:{port:4040},ssh:{...config.ssh,sharedFrom:'other'}},
        {...config,sshForward:{port:4040},ssh:{...config.ssh,enabled:false}},
        {...config,sshForward:{lan:{address:'0.0.0.0',peer:'192.168.1.6'}}},
      ]){
        expect(await registry.testConnection(item)).toMatchObject({success:false,diagnostic:{code:'SSH_LISTENER'}});
        expect(await registry.connect(item)).toMatchObject({status:'error',diagnostic:{code:'SSH_LISTENER'}});
      }
      expect(jump.observations.logins).toBe(0);
      const approved=vi.fn(async()=>true);
      config.sshForward={lan:{address:'192.168.250.17',peer:'192.168.250.17'}};
      expect(await registry.connect(config,undefined,approved)).toMatchObject({status:'error'});
      expect(approved).not.toHaveBeenCalled();
    }finally{await close();}
  },12000);

  it.runIf(process.env.CONNBASE_TEST_DEV_CBP_DIR)('并行建立两个目标只登录一次，单独释放、失联通知、回收和凭据隔离',async()=>{
    const {jump,registry,config,close}=await fixture();
    try{
      const owner={...config,ssh:{...config.ssh,share:true,hostFingerprint:jump.fingerprint}};
      const other={...config,id:'second',host:'second.internal.test',
        ssh:{...config.ssh,sharedFrom:owner.id,hostFingerprint:jump.fingerprint}};
      const start=()=>Promise.all([registry.connect(owner),registry.connect(other)]);
      expect((await start()).map(s=>s.status)).toEqual(['connected','connected']);
      expect(jump.observations).toMatchObject({logins:1,forwards:2});
      expect(registry.getSession(owner.id).tunnel!.localPort).not.toBe(registry.getSession(other.id).tunnel!.localPort);
      await registry.disconnect(owner.id);
      await registry.getSqlAdapter(other.id).ping();
      expect((await registry.testConnection({...owner,ssh:{...owner.ssh,password:'wrong'}})).success).toBe(false);
      expect((await registry.connect(owner)).status).toBe('connected');
      expect(jump.observations.logins).toBe(1);
      const lost=registry.onTunnelLost=vi.fn();
      jump.drop();
      await vi.waitFor(()=>expect(lost).toHaveBeenCalledTimes(2),{timeout:3000});
      expect(registry.getStatuses()).toEqual({});
      expect((await start()).map(s=>s.status)).toEqual(['connected','connected']);
      expect(jump.observations.logins).toBe(2);
      await registry.invalidateTunnelSource(owner.id);
      expect(registry.getStatuses()).toEqual({});
      expect((await registry.connect(other)).status).toBe('connected');
      expect(jump.observations.logins).toBe(3);
    } finally {await close();}
  },18000);
  it('用户核对前不发送凭据，指纹变化不能登录，核对后可重连',async()=>{
    const {jump,registry,config,close}=await fixture();
    try{
      const first=await registry.testConnection(config);
      expect(first).toMatchObject({success:false,diagnostic:{code:'SSH_TRUST_REQUIRED',fingerprint:jump.fingerprint}});
      config.ssh.hostFingerprint='SHA256:'+'A'.repeat(43);
      expect((await registry.connect(config)).diagnostic?.code).toBe('SSH_HOST_CHANGED');
      expect(jump.observations.logins).toBe(0);
      config.ssh.hostFingerprint=jump.fingerprint;
      expect((await registry.testConnection(config)).success).toBe(true);
      expect((await registry.connect(config)).sshActive).toBe(true);
      expect(()=>registry.requireIdle('drivers.ssh')).toThrow(/使用/);
      const port=registry.getSession(config.id).tunnel!.localPort;
      jump.drop();
      await vi.waitFor(()=>expect(registry.getStatuses()).toEqual({}),{timeout:3000});
      const server=createServer();
      await new Promise<void>((ok,fail)=>server.once('error',fail).listen(port,'127.0.0.1',ok));
      server.close();
      expect((await registry.connect(config)).status).toBe('connected');
    } finally {await close();}
  },16000);
  it('跳板机接收 TCP 后不回应 SSH 握手，超时关闭套接字并允许同一连接重试',async()=>{
    const {jump,registry,config,close}=await fixture();
    const sockets=new Set<Socket>();
    let receivedBanner=false;
    const silent=createServer(socket=>{
      sockets.add(socket);
      socket.on('error',()=>socket.destroy());
      socket.once('close',()=>sockets.delete(socket));
      let greeting='';
      socket.on('data',chunk=>{
        greeting+=chunk.toString('ascii');
        if(greeting.startsWith('SSH-2.0-')) receivedBanner=true;
      });
    });
    try{
      silent.listen(0,'127.0.0.1');
      await once(silent,'listening');
      const port=(silent.address() as AddressInfo).port;
      const result=await registry.testConnection({...config,connectionTimeoutMs:500,ssh:{...config.ssh,port}});
      expect(result).toMatchObject({success:false,diagnostic:{stage:'ssh',code:'SSH_TIMEOUT'}});
      expect(receivedBanner).toBe(true);
      await vi.waitFor(()=>expect(sockets.size).toBe(0),{timeout:2000});
      expect(registry.getStatuses()).toEqual({});
      config.ssh.hostFingerprint=jump.fingerprint;
      expect(await registry.connect(config)).toMatchObject({status:'connected',sshActive:true});
      expect(jump.observations.logins).toBe(1);
    }finally{
      for(const socket of sockets)socket.destroy();
      if(silent.listening)await new Promise<void>(done=>silent.close(()=>done()));
      await close();
    }
  },12000);
  it('转发被拒时稳定返回诊断',async()=>{
    const {jump,registry,config,close}=await fixture(true);
    try{
      config.ssh.hostFingerprint=jump.fingerprint;
      expect((await registry.testConnection(config)).diagnostic?.stage).toBe('forward');
      expect(jump.observations.forwards).toBe(1);
      expect(registry.getStatuses()).toEqual({});
    } finally {await close();}
  },8000);
});

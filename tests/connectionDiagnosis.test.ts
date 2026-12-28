import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Socket } from 'node:net';
import { once } from 'node:events';
import { ConnectionRegistry } from '../src/main/drivers/registry';
import { attachTestDriver } from './fixtures/connector';
import type { ConnectionConfig } from '../src/shared/types/connection';
import { createRequire } from 'node:module';

const {startBinlogServer}=createRequire(import.meta.url)('./fixtures/mysql-binlog.cjs');
const cleanup:Array<()=>Promise<void>>=[];
afterEach(async()=>{for (const stop of cleanup.splice(0).reverse()) await stop();vi.restoreAllMocks();});

async function listen(handler:(s:Socket)=>void){
  const sockets=new Set<Socket>();
  const server=createServer(socket=>{
    sockets.add(socket);
    socket.on('error',()=>socket.destroy()).on('close',()=>sockets.delete(socket));
    handler(socket);
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  cleanup.push(async()=>{for(const s of sockets)s.destroy();await new Promise<void>(done=>server.close(()=>done()));});
  return (server.address() as {port:number}).port;
}
function setup(port:number) {
  const registry=new ConnectionRegistry();
  cleanup.push(()=>registry.disconnectAll());
  const config:ConnectionConfig={
    id:'diag',name:'private-name',type:'mysql',env:'dev',host:'127.0.0.1',port,
    username:'private-user',password:'private-secret',database:'private-schema',connectionTimeoutMs:1500,
    ssh:{enabled:false,host:'',username:'',port:22,authMethod:'privateKey'},
    ssl:{enabled:false,rejectUnauthorized:true},createdAt:'',updatedAt:'',
    ...attachTestDriver(registry,'mysql'),
  };
  return {registry,config};
}
describe('MySQL 建连诊断',()=>{
  it('TCP 已连通但未收到握手就断开，不能误报密码错误',async()=>{
    const {registry,config}=setup(await listen(s=>s.end()));
    const result=await registry.testConnection(config);
    expect(result).toMatchObject({success:false,diagnostic:{stage:'handshake',code:'PROTOCOL_CONNECTION_LOST'}});
    expect(result.message).toContain('握手');
    expect(JSON.stringify(result)).not.toMatch(/private-|密码错误|127\.0\.0\.1/);
    expect((await registry.connect(config)).error).toContain('握手');
  });
  it('MySQL 账号被拒绝，错误详情不包含驱动返回的地址和账号',async()=>{
    const {registry,config}=setup(await listen(s=>{
      const error=Buffer.concat([Buffer.from([255,21,4]),Buffer.from('#28000Access denied for user private-user@private-host')]);
      s.end(Buffer.concat([Buffer.from([error.length,0,0,0]),error]));
    }));
    const result=await registry.testConnection(config);
    expect(result).toMatchObject({success:false,diagnostic:{stage:'auth'}});
    expect(JSON.stringify(result)).not.toContain('private-');
  });
  it('等待握手时可取消，保留相同 ID 已有会话，重新测试不受影响',async()=>{
    const server=await startBinlogServer();cleanup.push(()=>server.close());
    const {config,registry}=setup(server.port);
    expect((await registry.connect(config)).status).toBe('connected');
    let connected!:()=>void;
    const opened=new Promise<void>(resolve=>{connected=resolve;});
    const silent=await listen(()=>connected());
    const steps:string[]=[];
    const pending=registry.testConnection({...config,port:silent},{requestId:'request',report:step=>steps.push(step)});
    await opened;
    registry.cancelTest('request');
    expect((await pending).message).toContain('取消');
    expect(steps).toEqual(['plugin','connect']);
    expect(registry.getStatuses().diag.status).toBe('connected');
    expect((await registry.testConnection(config)).success).toBe(true);
  });
  it('已接收 TCP 但服务未返回握手时有明确超时，允许重试',async()=>{
    const {registry,config}=setup(await listen(()=>{}));
    expect((await registry.testConnection({...config,connectionTimeoutMs:90})).diagnostic?.stage).toBe('handshake');
  });
  it('不支持的来源和已停用的插件都不能触发数据库认证',async()=>{
    const socket=vi.fn((s:Socket)=>s.destroy());
    const {registry,config}=setup(await listen(socket));
    const unavailable=await registry.testConnection({...config,connectorSource:'remote'});
    expect(unavailable.diagnostic?.code).toBe('PLUGIN_UNAVAILABLE');
    vi.spyOn(registry.plugins,'authorize').mockRejectedValueOnce(new Error('插件已停用 private-secret'));
    const disabled=await registry.testConnection(config);
    expect(disabled.diagnostic?.code).toBe('PLUGIN_DISABLED');
    expect(JSON.stringify(disabled)).not.toContain('private-');
    expect(socket).not.toHaveBeenCalled();
  });
  it.each([['ENOTFOUND','dns'],['ETIMEDOUT','tcp'],['CERT_HAS_EXPIRED','tls'],['ER_BAD_DB_ERROR','database']])(
    '驱动错误 %s 提示 %s，不显示原文',async(code,stage)=>{
      const {registry,config}=setup(1);
      const driver=registry.plugins.load(registry.plugins.connector(config));
      const adapter=driver.createAdapter(config,config.host,config.port,false);
      vi.spyOn(registry.plugins,'load').mockReturnValueOnce({createAdapter:()=>adapter});
      vi.spyOn(adapter,'connect').mockRejectedValueOnce(Object.assign(new Error('private-secret'),{code}));
      const res=await registry.testConnection(config);
      expect(res.diagnostic).toMatchObject({stage,code});
      expect(JSON.stringify(res)).not.toContain('private-');
    });
  it('正常握手、版本查询和释放',async()=>{
    const server=await startBinlogServer(); cleanup.push(()=>server.close());
    const {registry,config}=setup(server.port);
    const result=await registry.testConnection(config);
    expect(result.success).toBe(true);
    expect(result.serverVersion).toContain('connbase-fixture');
    expect(registry.getStatuses()).toEqual({});
  });
});

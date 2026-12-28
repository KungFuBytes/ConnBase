import { requireAppVersion } from '../../shared/utils/pluginCompatibility';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import net, { type Socket } from 'node:net';
import tls from 'node:tls';
import { requireValid } from '../tools/localToolPackage';
import type { LocalToolStore } from '../tools/localTools';
import type { LocalTool } from '../../shared/types/localTools';
import type { ProtocolProfile } from '../../shared/types/pluginScript';
import { frame, type Frame } from './protocolFrame';
import type { CryptoStore } from '../security/cryptoStore';
import { identity, persistSettings } from './extensionGrants';
import { runScript } from './scriptRunner';
import { reportPluginFailure } from '../diagnostics/capture';

type Endpoint=Omit<ProtocolProfile,'connected'> & {origin:string; tls:boolean};
type Live={tool:LocalTool; connected:boolean; socket?:Socket; requestId?:string; abort?:AbortController};
type Confirm=(peer:ProtocolProfile,packet:string,tls:boolean)=>Promise<boolean>;

function validateEndpoint({name,host,port}:Omit<ProtocolProfile,'id'|'connected'>) {
  requireValid(typeof name==='string' && name.trim() && name.length<=100 && !/[\r\n\0]/.test(name),'请输入连接名称');
  requireValid(typeof host==='string' && host.length<=253 &&
    (net.isIP(host) || host.split('.').every(s=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(s))),'请输入有效的域名或 IP');
  requireValid(Number.isInteger(port) && port>=1 && port<=65535,'端口范围为 1 到 65535');
}

function exchange(socket:Socket,spec:Frame,signal:AbortSignal) {
  return new Promise<string>((resolve,reject)=>{
    const bytes=Buffer.alloc(32768);
    let size=0;
    const end=spec.untilHex && Buffer.from(spec.untilHex,'hex');
    const stop=()=>finish();
    const timer=setTimeout(stop,10000);
    function finish(data?:string) {
      clearTimeout(timer);
      signal.removeEventListener('abort',stop);
      socket.off('data',receive).off('close',stop).off('error',stop);
      if(data) resolve(data);
      else reject(new Error(signal.aborted?'已取消请求':'响应超时、断开或超出帧边界，已关闭连接'));
    }
    function receive(chunk:Buffer) {
      if (size+chunk.length>bytes.length) return stop();
      chunk.copy(bytes,size);
      const previous=size;
      size+=chunk.length;
      const received=bytes.subarray(0,size);
      const found=end ? received.indexOf(end,Math.max(0,previous-end.length+1)) : -1;
      const expected=spec.length ?? (end && found>=0 ? found+end.length : undefined);
      if (!expected || size<expected) return;
      if (size!==expected) return stop();
      finish(received.toString('hex'));
    }
    socket.on('data',receive).once('close',stop).once('error',stop);
    signal.addEventListener('abort',stop,{once:true});
    socket.write(Buffer.from(spec.hex,'hex'),error=>{if(error)stop();});
  });
}

/** The guest owns framing only. DNS, certificate verification, peers and sockets stay in the host. */
export class ProtocolHost {
  private readonly file:string;
  private endpoints:Endpoint[]=[];
  private readonly live=new Map<string,Live>();
  constructor(directory:string,private store:LocalToolStore,
    private vault:CryptoStore,private worker:string,private confirm:Confirm,
    private changed:(pluginId:string,count:number)=>void=()=>{}) {
    this.file=join(directory,'protocol-endpoints.json');
    try {
      if (existsSync(this.file)) {
        const sealed = JSON.parse(readFileSync(this.file,'utf8'));
        const rows:Endpoint[]=JSON.parse(this.vault.decrypt(sealed)!);
        requireValid(Array.isArray(rows),'连接列表无效');
        for (const row of rows) {
          validateEndpoint(row);
          requireValid(typeof row.id==='string' && typeof row.pluginId==='string' &&
            row.origin==='local' && typeof row.tls==='boolean','协议连接配置无效');
        }
        this.endpoints=rows;
      }
    } catch { this.corrupt=true; }
  }
  private corrupt=false;
  private persist(rows:Endpoint[]) {
    requireValid(!this.corrupt,'无法读取协议连接，原配置已保留');
    persistSettings(this.file,this.vault.encrypt(JSON.stringify(rows)));
    this.endpoints=rows;
  }
  private plugin(id:string) {
    const tool=this.store.list().find(tool=>tool.id===id);
    requireValid(tool?.enabled && tool.extension?.runtime.type==='protocol','协议连接器不可用');
    requireAppVersion(tool.minAppVersion);
    return tool;
  }
  private endpoint(id:string) {
    const entry=this.endpoints.find(p=>p.id===id);
    requireValid(entry,'未找到已保存的协议连接');
    const tool=this.plugin(entry.pluginId);
    const runtime=tool.extension!.runtime;
    requireValid(runtime.type==='protocol' && runtime.tls===entry.tls && entry.origin==='local','连接器来源或 TLS 配置已变更，请恢复原插件');
    return {entry,tool};
  }
  private view(entry:Endpoint):ProtocolProfile {
    const {id,name,host,port,pluginId}=entry;
    return {id,name,host,port,pluginId,connected:!!this.live.get(id)?.connected};
  }
  list(pluginId:string) {
    requireValid(!this.corrupt,'协议连接配置无法读取，原文件已保留');
    return this.endpoints.filter(p=>p.pluginId===pluginId).map(p=>this.view(p));
  }
  count() {
    return [...this.live.values()].filter(session=>session.connected).length;
  }
  save(data:Omit<ProtocolProfile,'id'|'connected'>) {
    validateEndpoint(data);
    const {name,host,port,pluginId}=data;
    const tool=this.plugin(pluginId);
    const runtime=tool.extension!.runtime;
    requireValid(runtime.type==='protocol' && this.endpoints.length<500,'连接器类型错误或已达 500 个连接');
    this.store.extensionFiles(tool);
    const entry={id:randomUUID(),pluginId,name:name.trim(),host,port,tls:runtime.tls,origin:'local'};
    this.persist([...this.endpoints,entry]);
    return this.view(entry);
  }
  remove(id:string) {
    this.disconnect(id);
    this.persist(this.endpoints.filter(p=>p.id!==id));
  }
  requireIdle(id:string) {
    requireValid(![...this.live.values()].some(s=>s.tool.id===id),'连接器正在使用，请先断开协议连接');
  }
  private check(id:string,session:Live) {
    requireValid(this.live.get(id)===session && identity(this.endpoint(id).tool)===identity(session.tool),'连接已断开或插件已更换');
  }
  async connect(id:string) {
    const {entry,tool}=this.endpoint(id);
    requireValid(!this.live.has(id),'该连接已打开或正在连接');
    const session:Live={tool,connected:false};
    this.live.set(id,session);
    try {
      this.store.extensionFiles(tool);
      this.check(id,session);
      await new Promise<void>((resolve,reject)=>{
        const {host,port}=entry;
        const socket=session.socket=entry.tls ?
          tls.connect({host,port,rejectUnauthorized:true,servername:net.isIP(host)?undefined:host}) : net.connect({host,port});
        const closed=()=>{
          if (this.live.get(id)===session) this.disconnect(id);
          reject(new Error(entry.tls?'TLS 握手或连接失败，请检查地址和证书':'无法连接，请检查地址和端口'));
        };
        const timer=setTimeout(()=>socket.destroy(),10000);
        socket.once('close',()=>{clearTimeout(timer);closed();}).on('error',closed);
        socket.once(entry.tls?'secureConnect':'connect',()=>{clearTimeout(timer);resolve();});
      });
      this.check(id,session);
      session.connected=true;
      this.changed(tool.id,this.count());
    } catch(error) {
      if(this.live.get(id)===session) this.disconnect(id);
      throw error;
    }
  }
  async send(id:string,text:string,requestId:string) {
    const {entry,tool}=this.endpoint(id);
    const session=this.live.get(id);
    requireValid(session?.connected && session.socket && !session.requestId,'请先连接或等待当前请求完成');
    requireValid(typeof text==='string' && typeof requestId==='string' && /^[a-zA-Z0-9_-]{1,80}$/.test(requestId),'无效请求');
    this.check(id,session);
    const signal=(session.abort=new AbortController()).signal;
    session.requestId=requestId;
    let sent=false;
    try {
      this.check(id,session);
      signal.throwIfAborted();
      const source=this.store.extensionFiles(tool).code!.toString('utf8');
      // The plugin owns encoding and decoding. Peer, transport and approval failures stay local.
      const failed=()=>reportPluginFailure('protocol_failed',tool);
      const encoded=await runScript(this.worker,source,{text,phase:'encode'},signal,failed);
      let packet:Frame;
      try { packet=frame(encoded); }
      catch (error) {
        if (!signal.aborted) failed();
        throw error;
      }
      this.check(id,session);
      requireValid(await this.confirm(this.view(entry),packet.hex,entry.tls),'已取消发送');
      this.check(id,session);
      signal.throwIfAborted();
      sent=true;
      const response=await exchange(session.socket,packet,signal);
      this.check(id,session);
      const result=await runScript(this.worker,source,{phase:'decode',text:response},signal,failed);
      this.check(id,session);
      signal.throwIfAborted();
      return result;
    } catch(error) {
      if (sent && this.live.get(id)===session) this.disconnect(id);
      throw error;
    } finally { session.requestId=undefined; session.abort=undefined; }
  }
  cancel(requestId:string) {
    for (const session of this.live.values()) {
      if (requestId && session.requestId===requestId) session.abort?.abort();
    }
  }
  invalidate() {
    for (const [id,session] of this.live) {
      try {this.check(id,session);} catch {this.disconnect(id);}
    }
  }
  disconnect(id:string) {
    const session=this.live.get(id);
    this.live.delete(id);
    session?.abort?.abort();
    session?.socket?.destroy();
    if (session?.connected) this.changed(session.tool.id,this.count());
  }
  close() { for(const id of this.live.keys()) this.disconnect(id); }
}

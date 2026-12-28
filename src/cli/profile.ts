import { open, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { isRecord, readLocalPackage, requireValid } from '../main/tools/localToolPackage';
import { parsePublishManifest } from '../main/tools/localTools';
import { ConnectionRegistry } from '../main/drivers/registry';
import { assertReadOnlySql } from '../../sdk/readOnlySql';
import { qualifyTable, quoteIdent } from '../shared/utils/sqlUtils';
import type { LocalTool } from '../shared/types/localTools';
import type { ConnectionConfig } from '../shared/types/connection';

interface Grant { id:string; name:string; schema?:string; columns:string[]; rows:boolean }
interface Entry { config:ConnectionConfig; tables:Grant[]; driver:'sqlite'|'mysql'|'postgresql' }
const invalid='独立配置格式错误，请核对版本、字段和授权范围。';
const denied='没有该连接、表或数据的读取权限。';

function record(item:unknown,allowed:string[]):asserts item is Record<string,unknown> {
  requireValid(isRecord(item) && Object.keys(item).every(k=>allowed.includes(k)),invalid);
}
function label(text:unknown):asserts text is string {
  requireValid(typeof text==='string' && text.length<=128 && !!text.trim() && !/[\x00-\x1f\x7f]/.test(text),invalid);
}
function alias(id:unknown):asserts id is string {
  label(id);
  requireValid(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(id),invalid);
}
function integer(v:unknown,max:number):asserts v is number {
  requireValid(typeof v==='number' && Number.isInteger(v) && v>=1 && v<=max,invalid);
}

function grants(items:unknown,driver:string):Grant[] {
  requireValid(Array.isArray(items) && items.length>0 && items.length<=128,invalid);
  const names=new Set<string>();
  return items.map(item=>{
    record(item,['id','name','columns','rows',...(driver==='postgresql'?['schema']:[])]);
    const {id,name,columns,rows,schema}=item;
    alias(id); label(name);
    if (schema!==undefined) label(schema);
    requireValid(!names.has(id) && typeof rows==='boolean' && Array.isArray(columns) &&
      columns.length>0 && columns.length<=128 && new Set(columns).size===columns.length,invalid);
    for(const field of columns) label(field);
    names.add(id);
    return {id,name,columns,rows,schema};
  });
}

async function parseConfig(file:string):Promise<unknown> {
  const handle=await open(file,'r');
  try {
    const size=(await handle.stat()).size;
    requireValid(size>0 && size<=256*1024,invalid);
    const data=Buffer.alloc(size+1);
    const {bytesRead}=await handle.read(data);
    requireValid(bytesRead===size,invalid);
    return JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(data.subarray(0,size)));
  } catch { throw Error(invalid); }
  finally { await handle.close(); }
}

/** No desktop profile, discovery token, or database credentials cross this boundary. */
export async function openProfile(file:string) {
  const root=dirname(resolve(file));
  const raw=await parseConfig(file).catch(()=>{throw Error(invalid);});
  record(raw,['schemaVersion','connections']);
  requireValid(raw.schemaVersion===1 && Array.isArray(raw.connections) && raw.connections.length>=1 && raw.connections.length<=16,invalid);
  const entries=new Map<string,Entry>();
  const packages=new Map<string,{tool:LocalTool; code:Buffer; hash:string}>();
  for (const spec of raw.connections) {
    requireValid(isRecord(spec),invalid);
    const {id,driver,package:cbp,sha256}=spec;
    requireValid(driver==='mysql'||driver==='postgresql'||driver==='sqlite',invalid);
    record(spec,['id','driver','package','sha256','tables',...(driver==='sqlite'?['file']:['host','port','database','username','passwordEnv','tls'])]);
    alias(id); label(cbp);
    requireValid(!entries.has(id) && cbp.endsWith('.cbp') && typeof sha256==='string' && /^[a-f0-9]{64}$/.test(sha256),invalid);
    const tables=grants(spec.tables,driver);
    const pkg=await readLocalPackage(resolve(root,cbp)).catch(()=>{throw Error('无法验证连接器包，请检查文件和签名。');});
    requireValid(pkg.archiveHash===sha256 && pkg.code,'连接器包摘要不匹配。');
    const tool=parsePublishManifest(pkg.manifest,pkg.code,pkg.panel,pkg.archiveHash);
    requireValid(tool.connector?.driver===driver && tool.connector.profile.kind==='sql' &&
      (!packages.has(tool.id)||packages.get(tool.id)!.hash===sha256),'连接器类型、版本或来源不一致。');
    packages.set(tool.id,{tool,code:pkg.code,hash:sha256});
    const config:ConnectionConfig={id,name:id,type:driver,env:'local',readOnly:true,
      connectorId:tool.id,connectorSource:'local',createdAt:'',updatedAt:'',host:'',port:0,connectionTimeoutMs:10000,
      ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'},ssl:{enabled:false,rejectUnauthorized:true}};
    if (driver==='sqlite') {
      label(spec.file);
      const path=resolve(root,spec.file);
      requireValid(await stat(path).then(s=>s.isFile()&&s.size>0,()=>false),'SQLite 文件不存在或为空。');
      config.filePath=path;
      config.database='main';
    } else {
      const {host,port,database,username,passwordEnv,tls}=spec;
      label(host); label(username); label(database); label(passwordEnv); integer(port,65535);
      requireValid(typeof tls==='boolean' && (tls || host==='127.0.0.1' || host==='::1') &&
        /^CONNBASE_DB_[A-Z0-9_]{1,64}$/.test(passwordEnv),'远程连接须验证 TLS，请检查密码环境变量名。');
      const password=process.env[passwordEnv];
      requireValid(!!password,'未提供指定的数据库密码环境变量。');
      Object.assign(config,{host,port,database,username,password});
      config.ssl.enabled=tls;
    }
    entries.set(id,{config,driver,tables});
  }
  const registry=new ConnectionRegistry();
  const installed={
    list:()=>[...packages.values()].map(p=>p.tool),
    driverSource:(tool:LocalTool)=>packages.get(tool.id)!.code,
    assertRunnable:async()=>{throw Error('独立模式仅支持本地签名包。');},
  };
  registry.plugins.attach(installed);
  let closed=false;

  async function connect(entry:Entry) {
    requireValid(!closed,'独立会话已结束。');
    if (!Object.hasOwn(registry.getStatuses(),entry.config.id)) {
      const state=await registry.connect(entry.config);
      if (state.status!=='connected') throw Error('独立连接失败，请核对账号、只读权限、TLS 和可达性。');
    }
    return registry.getSqlAdapter(entry.config.id);
  }

  async function call(name:string,args:unknown) {
    requireValid(!closed,'独立会话已结束。');
    if (name==='list_connections') {
      record(args,[]);
      return [...entries].map(([id,e])=>({id,driver:e.driver,tables:e.tables.map(t=>({id:t.id,rows:t.rows}))}));
    }
    requireValid(name==='describe_table'||name==='read_rows',denied);
    record(args,['connection','table',...(name==='read_rows'?['limit','page']:[])]);
    alias(args.connection); alias(args.table);
    const entry=entries.get(args.connection);
    const grant=entry?.tables.find(g=>g.id===args.table);
    requireValid(entry && grant && (name!=='read_rows'||grant.rows),denied);
    const {limit=50,page=1}=args;
    integer(limit,200); integer(page,100000);
    const adapter=await connect(entry);
    const {config,driver}=entry;
    const db=config.database!;
    const metadata=await adapter.getTableStructure(db,grant.name,grant.schema).catch(()=>{throw Error('无法读取获准的表结构。');});
    const columns=grant.columns.map(field=>{
      const c=metadata.columns.find(c=>c.name===field);
      requireValid(c,'表结构变化，请重新确认字段授权。');
      return {name:c.name,type:c.type,nullable:c.nullable,primaryKey:c.primaryKey};
    });
    if (name==='describe_table') return {columns};
    const keys=metadata.columns.filter(c=>c.primaryKey);
    requireValid(keys.length>0,'仅允许按完整主键分页读取。');
    const quote=(field:string)=>quoteIdent(field,driver);
    const sql='SELECT '+grant.columns.map(quote).join(', ')+' FROM '+qualifyTable(grant.name,driver,db,grant.schema)+
      ' ORDER BY '+keys.map(c=>quote(c.name)).join(', ')+' LIMIT '+limit+' OFFSET '+((page-1)*limit);
    assertReadOnlySql(sql,driver);
    const response=await adapter.executeQuery(sql,db,AbortSignal.timeout(15000)).catch(()=>{throw Error('读取失败。');});
    const result=response.results[0];
    requireValid(!response.hasError && response.results.length===1 && !result.error && !result.cancelled &&
      result.rows.length<=limit && result.rows.every(r=>grant.columns.every(col=>Object.hasOwn(r,col))),'读取失败或字段不匹配。');
    const rows=result.rows.map(r=>Object.fromEntries(grant.columns.map(f=>[f,r[f]])));
    requireValid(Buffer.byteLength(JSON.stringify(rows))<=1024*1024,'结果超过 1 MiB，请缩小分页或列范围。');
    return {page,limit,columns:grant.columns,rows};
  }

  async function doctor() {
    const report=[];
    for (const [id,entry] of entries) {
      try {
        await connect(entry);
        for (const t of entry.tables) {
          const args={connection:id,table:t.id};
          await call('describe_table',args);
          if (t.rows) await call('read_rows',{...args,limit:1});
        }
        report.push({id,ok:true,tables:entry.tables.length});
      } catch { report.push({id,ok:false}); }
    }
    return {ok:report.every(s=>s.ok),connections:report};
  }
  return {call,doctor,close:()=>{closed=true;return registry.disconnectAll();}};
}
export type Profile = Awaited<ReturnType<typeof openProfile>>;

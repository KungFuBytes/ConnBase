import {davLocation} from '../main/sync/transport';
import { open, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { isRecord, readLocalPackage, requireValid } from '../main/tools/localToolPackage';
import { parsePublishManifest } from '../main/tools/localTools';
import { ConnectionRegistry } from '../main/drivers/registry';
import { assertReadOnlySql } from '../../sdk/readOnlySql';
import { qualifyTable, quoteIdent } from '../shared/utils/sqlUtils';
import type { LocalTool } from '../shared/types/localTools';
import type { ConnectionConfig } from '../shared/types/connection';

export type Operation = 'schema' | 'rows' | 'summary';
interface Grant { id:string; name:string; schema?:string; columns:string[]; operations:Operation[] }
interface Entry { config:ConnectionConfig; tables:Grant[]; driver:'sqlite'|'mysql'|'postgresql' }
export interface WebSyncPolicy {workspace:string;targets:string[];sources:string[]}
export interface WebGrant {
  sync:WebSyncPolicy|null;
  id:string;
  tokenSha256:string;
  expiresAt:string;
  tables:Array<{connection:string;table:string;operations:Operation[]}>;
}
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

function operations(value:unknown):asserts value is Operation[] {
  requireValid(Array.isArray(value) && value.length>0 && new Set(value).size===value.length &&
    value.every(op=>['schema','rows','summary'].includes(op)),invalid);
}

function webGrants(raw:unknown,entries:Map<string,Entry>):WebGrant[] {
  requireValid(Array.isArray(raw) && raw.length<=128,invalid);
  const workspaces=new Set<string>(), ids=new Set<string>(), tokens=new Set<string>();
  return raw.map(item=>{
    record(item,['sync','id','tokenSha256','expiresAt','tables']);
    const {id,tokenSha256,expiresAt,tables}=item;
    alias(id);
    requireValid(!ids.has(id) && typeof tokenSha256==='string' && /^[a-f0-9]{64}$/.test(tokenSha256) &&
      !tokens.has(tokenSha256) && typeof expiresAt==='string' && Number.isFinite(Date.parse(expiresAt)) &&
      new Date(expiresAt).toISOString()===expiresAt && Array.isArray(tables) && tables.length>0,invalid);
    ids.add(id); tokens.add(tokenSha256);
    const seen=new Set<string>();
    const allowed=tables.map(t=>{
      record(t,['connection','table','operations']);
      const {connection,table,operations:ops}=t;
      alias(connection);alias(table);operations(ops);
      const base=entries.get(connection)?.tables.find(g=>g.id===table);
      const key=connection+'/'+table;
      requireValid(base && ops.every(op=>base.operations.includes(op)) && !seen.has(key),invalid);
      seen.add(key);
      return {connection,table,operations:ops};
    });
    const sync=item.sync;
    if(sync===null)return {id,tokenSha256,expiresAt,tables:allowed,sync:null};
    record(sync,['workspace','targets','sources']);
    const {workspace,targets,sources}=sync;
    alias(workspace);
    requireValid(!workspaces.has(workspace) && Array.isArray(targets) && targets.length>0 && targets.length<=16 &&
      new Set(targets).size===targets.length && targets.every(url=>typeof url==='string'&&davLocation(url)===url) &&
      Array.isArray(sources) && new Set(sources).size===sources.length &&
      sources.every(key=>allowed.some(t=>t.connection===key)),invalid);
    workspaces.add(workspace);
    return {id,tokenSha256,expiresAt,tables:allowed,sync:{workspace,targets,sources}};
  });
}

function grants(items:unknown,driver:string):Grant[] {
  requireValid(Array.isArray(items) && items.length>0 && items.length<=128,invalid);
  const names=new Set<string>();
  return items.map(item=>{
    record(item,['id','name','columns','operations',...(driver==='postgresql'?['schema']:[])]);
    const {id,name,columns,operations:ops,schema}=item;
    alias(id); label(name);
    operations(ops);
    if (schema!==undefined) label(schema);
    requireValid(!names.has(id) && Array.isArray(columns) &&
      columns.length>0 && columns.length<=128 && new Set(columns).size===columns.length,invalid);
    for(const field of columns) label(field);
    names.add(id);
    return {id,name,columns,operations:ops,schema};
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
  record(raw,['schemaVersion','connections','webGrants']);
  requireValid(raw.schemaVersion===3 && Array.isArray(raw.webGrants) && Array.isArray(raw.connections) &&
    raw.connections.length>=1 && raw.connections.length<=16,invalid);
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
  webGrants(raw.webGrants,entries);
  const connectionSnapshot=JSON.stringify(raw.connections);
  async function currentWebGrants() {
    const current=await parseConfig(file).catch(()=>{throw Error(invalid);});
    record(current,['schemaVersion','connections','webGrants']);
    requireValid(current.schemaVersion===3 && JSON.stringify(current.connections)===connectionSnapshot,
      '独立连接或授权列已变化，请核对配置后重新启动。');
    return webGrants(current.webGrants,entries);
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

  async function call(name:string,args:unknown,web?:WebGrant) {
    requireValid(!closed,'独立会话已结束。');
    const allowed=(connection:string,grant:Grant)=>web
      ? grant.operations.filter(op=>web.tables.some(t=>t.connection===connection && t.table===grant.id && t.operations.includes(op)))
      : grant.operations;
    if (name==='list_connections') {
      record(args,[]);
      return [...entries].map(([id,e])=>({id,driver:e.driver,
        tables:e.tables.map(t=>({id:t.id,operations:[...allowed(id,t)]})).filter(t=>t.operations.length)}))
        .filter(e=>e.tables.length);
    }
    const operation=name==='describe_table'?'schema':name==='read_rows'?'rows':name==='summarize_table'?'summary':undefined;
    requireValid(operation,denied);
    record(args,['connection','table',...(name==='read_rows'?['limit','page']:[])]);
    alias(args.connection); alias(args.table);
    const entry=entries.get(args.connection);
    const grant=entry?.tables.find(g=>g.id===args.table);
    requireValid(entry && grant && allowed(args.connection,grant).includes(operation),denied);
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
    const quote=(field:string)=>quoteIdent(field,driver);
    const table=qualifyTable(grant.name,driver,db,grant.schema);
    if (name==='summarize_table') {
      // Only return counts. Never retrieve sample values or infer permission to browse rows.
      const counts=grant.columns.map((col,i)=>'COUNT('+quote(col)+') AS '+quote('c'+i));
      const sql='SELECT COUNT(*) AS '+quote('total')+', '+counts.join(', ')+' FROM '+table;
      assertReadOnlySql(sql,driver);
      const response=await adapter.executeQuery(sql,db,AbortSignal.timeout(15000)).catch(()=>{throw Error('统计失败。');});
      const result=response.results[0];
      requireValid(!response.hasError && response.results.length===1 && !result.error && !result.cancelled &&
        result.rows.length===1,'统计失败。');
      const count=(key:string)=>{
        const value=result.rows[0][key];
        requireValid((typeof value==='number' && Number.isSafeInteger(value) && value>=0) ||
          (typeof value==='string' && /^\d{1,32}$/.test(value)) || (typeof value==='bigint' && value>=0n),'统计结果无效。');
        return BigInt(value);
      };
      const total=count('total');
      return {total:total.toString(),columns:grant.columns.map((name,i)=>{
        const nonNull=count('c'+i);
        requireValid(nonNull<=total,'统计结果无效。');
        return {name,nonNull:nonNull.toString(),nulls:(total-nonNull).toString()};
      })};
    }
    const keys=metadata.columns.filter(c=>c.primaryKey);
    requireValid(keys.length>0,'仅允许按完整主键分页读取。');
    const sql='SELECT '+grant.columns.map(quote).join(', ')+' FROM '+table+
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
          if (t.operations.includes('schema')) await call('describe_table',args);
          if (t.operations.includes('rows')) await call('read_rows',{...args,limit:1});
          if (t.operations.includes('summary')) await call('summarize_table',args);
        }
        report.push({id,ok:true,tables:entry.tables.length});
      } catch { report.push({id,ok:false}); }
    }
    return {ok:report.every(s=>s.ok),connections:report};
  }
  function syncSource(grant:WebGrant,id:string):ConnectionConfig {
    const entry=entries.get(id);
    requireValid(entry && grant.sync?.sources.includes(id) && grant.tables.some(t=>t.connection===id),denied);
    const {config:c}=entry;
    // Never copy the credential, file, package path or physical table grants.
    return {id,name:id,type:c.type,env:'local',readOnly:true,connectorId:c.connectorId,connectorSource:'local',
      host:c.host,port:c.port,database:c.database,username:c.username,connectionTimeoutMs:10000,createdAt:'',updatedAt:'',
      ssl:{enabled:c.ssl.enabled,rejectUnauthorized:true},ssh:{enabled:false,host:'',port:22,username:'',authMethod:'password'}};
  }
  return {call,doctor,currentWebGrants,syncSource,close:()=>{closed=true;return registry.disconnectAll();}};
}
export type Profile = Awaited<ReturnType<typeof openProfile>>;

import {actionGrant,actionGrants} from '../../shared/utils/pluginActions';
import { appVersionIssue, requireAppVersion } from '../../shared/utils/pluginCompatibility';
import { createHash, randomUUID } from 'node:crypto';
import { basename, join, isAbsolute, extname } from 'node:path';
import { lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import {isPanelService,panelServices,type LocalTool} from '../../shared/types/localTools';
import { supportsGrant, type ExtensionAccess, type PluginGrant } from '../../shared/types/pluginScript';
import { isRecord, requireValid } from '../tools/localToolPackage';
import { isPluginId } from '../tools/localToolExtension';

interface Program { path:string; sha256:string }
interface Grant { key:string; id:string; channel?:PluginGrant; program?:Program }
const invalid='插件授权文件 extension-access.json 无效或版本不受支持。请备份并移走该文件后重启 ConnBase，重新授权。';

function readSettings(file:string) {
  try { return readFileSync(file,'utf8'); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code==='ENOENT') return undefined;
    throw new Error('无法读取插件授权文件 extension-access.json，请检查文件权限。');
  }
}

function decode(source:string):Grant[] {
  let data:unknown;
  try { data=JSON.parse(source); } catch { throw new Error(invalid); }
  requireValid(isRecord(data) && Object.keys(data).length===2 && data.version===1 && Array.isArray(data.grants),invalid);
  const digest=/^[0-9a-f]{64}$/;
  const rows:Grant[]=[];
  for (const row of data.grants) {
    requireValid(isRecord(row) && Object.keys(row).length===3 && typeof row.id==='string' && isPluginId(row.id,false) &&
      typeof row.key==='string' && digest.test(row.key),invalid);
    const {id,key,channel,program}=row;
    requireValid(!rows.some(r=>r.id===id && (r.key!==key || !r.channel || !channel || r.channel===channel)),invalid);
    if (program!==undefined) {
      requireValid(isRecord(program) && Object.keys(program).length===2 && typeof program.path==='string' &&
        isAbsolute(program.path) && typeof program.sha256==='string' && digest.test(program.sha256),invalid);
      rows.push({key,id,program:{path:program.path,sha256:program.sha256}});
    } else {
      requireValid(channel==='ai' || channel==='mcp' || channel==='cli' || isPanelService(channel) || actionGrant(channel),invalid);
      rows.push({key,id,channel});
    }
  }
  return rows;
}
export function identity(tool: LocalTool) {
  return createHash('sha256').update(JSON.stringify([tool.id,tool.version,tool.minAppVersion,tool.scriptHash])).digest('hex');
}

export function persistSettings(path:string, value:unknown) {
  const tmp=path+'.'+randomUUID()+'.tmp';
  try {
    writeFileSync(tmp, JSON.stringify(value),{flag:'wx',mode:0o600});
    renameSync(tmp,path);
  } finally { rmSync(tmp,{force:true}); }
}

export function fingerprint(path:string):Program {
  requireValid(isAbsolute(path) && !path.startsWith('\\\\') && (process.platform!=='win32' || extname(path).toLowerCase()==='.exe'),'请选择本机可执行文件');
  const stat=lstatSync(path);
  requireValid(stat.isFile() && stat.size>0 && stat.size<=128*1024*1024,'程序须为不超过 128 MiB 的常规文件');
  return {path:realpathSync(path),sha256:createHash('sha256').update(readFileSync(path)).digest('hex')};
}

/** Only the host writes channel grants and local program bindings. */
export class ExtensionGrants {
  private readonly file:string;
  private rows:Grant[]=[];
  private snapshot?:string;
  private readError?:Error;
  private changes=0;
  get syncRevision(){return this.changes;}
  constructor(directory:string) {
    mkdirSync(directory,{recursive:true});
    this.file=join(directory,'extension-access.json');
    try {
      this.snapshot=readSettings(this.file);
      if (this.snapshot!==undefined) this.rows=decode(this.snapshot);
    } catch (error) {
      // Keep the desktop usable but deny all access and surface the error in permission controls.
      this.readError=error instanceof Error ? error : new Error(invalid);
    }
  }

  private get(tool:LocalTool,channel?:PluginGrant) {
    if (this.readError) throw this.readError;
    const key=identity(tool);
    return this.rows.find(row=>row.key===key && row.id===tool.id && row.channel===channel);
  }
  private save(rows:Grant[]) {
    if (this.readError) throw this.readError;
    requireValid(readSettings(this.file)===this.snapshot,'插件授权文件已改变，请重新启动 ConnBase。');
    const data={version:1,grants:rows};
    persistSettings(this.file,data);
    this.snapshot=JSON.stringify(data);
    this.rows=rows;
    this.changes++;
  }
  clear(id:string) {
    if(this.rows.some(row=>row.id===id)) this.save(this.rows.filter(row=>row.id!==id));
  }
  /** Each channel retains its own row identity until revoked, even if another channel changes. */
  pin(tool:LocalTool,channel:PluginGrant) {
    const grant=this.get(tool,channel);
    return () => !!grant && grant===this.get(tool,channel) && this.allowed(tool,channel);
  }
  private allowed(tool:LocalTool,channel:PluginGrant){
    return !!this.get(tool,channel) && tool.enabled &&
      !appVersionIssue(tool.minAppVersion) && supportsGrant(tool,channel);
  }
  state(tool:LocalTool):ExtensionAccess {
    const allowed=(channel:PluginGrant)=>this.allowed(tool,channel);
    const ai=allowed('ai'),mcp=allowed('mcp'),cli=allowed('cli');
    const actions=actionGrants(tool.extension).map(key=>[key,allowed(key)] as const);
    const slug=tool.id.replace(/[^a-z0-9]/g,'_').slice(0,39);
    const program=this.get(tool)?.program;
    return {ai,mcp,cli,name:ai||mcp||cli||actions.some(([,on])=>on)?'cb_'+slug+'_'+identity(tool).slice(0,16):undefined,
      ...Object.fromEntries(actions),
      ...Object.fromEntries(panelServices(tool.extension).map(key=>[key,allowed(key)])),
      program:program?basename(program.path):undefined};
  }
  grant(tool:LocalTool,channel:PluginGrant,enabled:boolean) {
    requireValid(supportsGrant(tool,channel) && typeof enabled==='boolean','该插件不支持此授权');
    requireValid(!enabled || tool.enabled,'插件未启用或已撤销');
    if (enabled) requireAppVersion(tool.minAppVersion);
    if (!!this.get(tool,channel)===enabled) return;
    const key=identity(tool);
    const rows=this.rows.filter(row=>row.id!==tool.id || (row.key===key && row.channel && row.channel!==channel));
    if (enabled) rows.push({id:tool.id,key,channel});
    this.save(rows);
  }
  bind(tool:LocalTool,program:Program) {
    requireValid(tool.extension?.runtime.type==='stdio','只允许为 stdio 绑定程序');
    requireValid(fingerprint(program.path).sha256===program.sha256,'程序已变更，请重新绑定');
    this.save([...this.rows.filter(row=>row.id!==tool.id),{id:tool.id,key:identity(tool),program}]);
  }
  executable(tool:LocalTool) {
    const data=this.get(tool)?.program;
    requireValid(tool.extension?.runtime.type==='stdio' && data && typeof data.path==='string','请先为当前插件绑定受信任的本机程序');
    const fresh=fingerprint(data.path);
    requireValid(fresh.path===data.path && fresh.sha256===data.sha256,'本机程序已变化，请重新核对和绑定');
    return data.path;
  }
}

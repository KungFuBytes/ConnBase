import { PublisherPolicy, validatePublisher } from './publishers';
import {validFilesystemDeclarations} from '../../shared/utils/virtualFiles';
import { pluginCatalog } from '../../shared/plugins/catalog';
import { bindingTargets } from '../../shared/types/localTools';
import { validDriverActions, validDriverFields } from '../../shared/utils/driverFields';
import releases from '../../../bundled-plugins.lock.json';
import { BINLOG_READER } from '../../shared/types/binlog';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { extensionPermissions, isScriptProfile, type ConnectorSummary, type DriverDescriptor, type LocalTool, type ToolPreview } from '../../shared/types/localTools';
import { requireAppVersion } from '../../shared/utils/pluginCompatibility';
import { isToolVersion, newer } from '../../shared/utils/toolVersion';
import { isRecord, MAX_PACKAGE, parseCbpBytes, readLocalPackage, requireValid } from './localToolPackage';
import { checkExtensionFiles, isPluginId, requireUtf8File, validateExtension } from './localToolExtension';
import {checkLocalizations} from '../../shared/plugins/localization';
import {validAssetList} from '../../shared/plugins/panelAssets';
export { isPluginId } from './localToolExtension';

export class UnsupportedPluginIndex extends Error {}

const MAX_TOOLS = 200;
const MAX_STORE_BYTES = 1024 * 1024;
const PREVIEW_TTL = 5 * 60 * 1000;
const TOOL_KEYS = ['id', 'name', 'author', 'description', 'version', 'minAppVersion', 'localizations', 'assets','publisher'];
const LOCAL_FIELDS = [...TOOL_KEYS, 'filter', 'connector', 'enabled', 'script', 'scriptHash', 'extension'];
const MANIFEST_KEYS = [...TOOL_KEYS, 'schemaVersion', 'kind', 'extension', 'targets', 'permissions'];
type Installed = LocalTool & { archiveHash?: string };
const SHA256 = /^[0-9a-f]{64}$/;
const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

function publicTool({ archiveHash, ...tool }: Installed): LocalTool {
  return tool;
}

function text(input: unknown, limit: number, field: string): string {
  requireValid(typeof input === 'string' && input.length > 0 && input.length <= limit
    && input.trim() === input && !/[\x00-\x1f\x7f\ud800-\udfff\u202a-\u202e\u2066-\u2069\ufeff]/u.test(input),
    '请检查 ' + field + '，需为 1 至 ' + limit + ' 个字符的有效文本');
  return input;
}

function onlyKeys(record: Record<string, unknown>, keys: string[], field: string) {
  requireValid(Object.keys(record).every(k => keys.includes(k)), field + ' 中有不支持的字段');
}

function validateFilter(input: unknown): LocalTool['filter'] {
  requireValid(isRecord(input) && Object.keys(input).length, 'filter 至少需要一个数据库、表名或操作条件');
  onlyKeys(input, ['database', 'table', 'operation'], 'filter');
  const result: LocalTool['filter'] = {};
  if (input.table !== undefined) result.table = text(input.table, 64, 'filter.table');
  if (input.database !== undefined) result.database = text(input.database, 64, 'filter.database');
  if (input.operation !== undefined) {
    requireValid(input.operation === 'INSERT' || input.operation === 'UPDATE' || input.operation === 'DELETE',
      'filter.operation 仅支持 INSERT、UPDATE、DELETE');
    result.operation = input.operation;
  }
  return result;
}

/** 校验驱动名称和默认端口，完整能力声明由 isDriver 校验。 */
function isConnectorSummary(value: unknown): value is ConnectorSummary {
  if (!isRecord(value) || Object.keys(value).length !== 2) return false;
  const { driver, defaultPort } = value;
  return typeof driver === 'string' && /^[a-z][a-z0-9_]{0,31}$/.test(driver) &&
    typeof defaultPort === 'number' && Number.isInteger(defaultPort) && defaultPort >= 0 && defaultPort <= 65535;
}

function isDriver(value: unknown): value is DriverDescriptor {
  if (!isRecord(value) || Object.keys(value).length !== 3 ||
      !isConnectorSummary({driver:value.driver,defaultPort:value.defaultPort})) return false;
  const p = value.profile;
  if (!isRecord(p) || Object.keys(p).some(k=>!['kind','transport','capabilities','accentColor','defaults','fields','actions','filesystems'].includes(k))) return false;
  if(p.kind==='filesystem' || p.filesystems!==undefined){
    if(!validFilesystemDeclarations(p.filesystems))return false;
    const bound=p.filesystems.some(f=>f.scope==='connection');
    if(p.kind==='filesystem' && bound===(p.transport==='standalone'))return false;
  }
  if(p.transport==='standalone' && (p.kind!=='filesystem' || value.defaultPort!==0 ||
    p.fields!==undefined || p.actions!==undefined || p.defaults!==undefined ||
    !Array.isArray(p.capabilities) || p.capabilities.length))return false;
  if (p.fields!==undefined && !validDriverFields(p.fields)) return false;
  if (p.actions!==undefined && !validDriverActions(p.actions,p.fields)) return false;
  if (p.defaults !== undefined && (!isRecord(p.defaults) || Object.entries(p.defaults).some(([key, val]) =>
    !['username','database'].includes(key) || !text(val,64,'defaults.'+key)))) return false;
  return typeof p.kind === 'string' && ['sql','mongodb','redis','elasticsearch','ssh','filesystem'].includes(p.kind)
    && (p.transport === 'standalone' || (p.transport === 'file' ? value.defaultPort === 0 && p.kind === 'sql'
      : (p.transport === 'tcp' || p.transport === 'ssh') && value.defaultPort !== 0))
    && (p.kind === 'ssh') === (p.transport === 'ssh')
    && typeof p.accentColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(p.accentColor)
    && Array.isArray(p.capabilities) && p.capabilities.length <= 16
    && new Set(p.capabilities).size === p.capabilities.length
    && p.capabilities.every(cap => typeof cap === 'string' && /^[a-z][a-z0-9.-]{0,63}$/.test(cap));
}

function validateTool(input: Record<string, unknown>, enabled: unknown): LocalTool {
  const id = text(input.id, 100, 'id');
  requireValid(isPluginId(id, input.connector !== undefined),
    '工具标识仅支持小写字母、数字和分隔符 . 或 -，请避开内置标识');
  const version = text(input.version, 64, 'version');
  requireValid(isToolVersion(version), '版本号需符合 SemVer，例如 1.0.0');
  requireValid(isToolVersion(input.minAppVersion), 'minAppVersion 必须为有效的最低客户端 SemVer 版本号');
  requireValid(typeof enabled === 'boolean', '工具启用状态无效');
  const tool: LocalTool = {
    id,
    version,
    minAppVersion: input.minAppVersion,
    name: text(input.name, 64, 'name'),
    description: text(input.description, 512, 'description'),
    author: input.author === undefined ? '未署名' : text(input.author, 100, 'author'),
    filter: {},
    enabled,
  };
  if (input.script === 'extension') tool.extension = validateExtension(input.extension, id);
  else requireValid(input.extension === undefined, '该插件不允许附加扩展配置');
  if(Object.hasOwn(input,'publisher')){
    requireValid(!input.connector && tool.extension?.runtime.type!=='protocol','连接器不能使用工具作者签名');
    tool.publisher=validatePublisher(input.publisher,id,input.author);
  }
  if (input.script !== undefined || input.scriptHash !== undefined) {
    requireValid(input.connector === undefined && isRecord(input.filter) && !Object.keys(input.filter).length,
      '脚本插件不能同时声明连接器或筛选条件');
    requireValid(isScriptProfile(input.script) && typeof input.scriptHash === 'string' && SHA256.test(input.scriptHash),
      '脚本权限或摘要无效');
    tool.script = input.script;
    tool.scriptHash = input.scriptHash;
  } else if (input.connector !== undefined) {
    requireValid(isRecord(input.filter) && !Object.keys(input.filter).length, '连接器不能包含筛选条件');
    requireValid(isDriver(input.connector) && input.connector.driver !== id, '连接器的 driver、defaultPort 或 profile 声明无效');
    if (input.connector.profile.capabilities.includes(BINLOG_READER)) {
      requireValid(input.connector.driver === 'mysql' && input.connector.profile.kind === 'sql',
        'mysql.binlog.read 仅适用于 MySQL 的 SQL 连接器');
    }
    tool.connector = { ...input.connector };
  } else {
    tool.filter = validateFilter(input.filter);
  }
  if(Object.hasOwn(input,'localizations')){
    checkLocalizations(tool,input.localizations);
    tool.localizations=input.localizations;
  }
  if(Object.hasOwn(input,'assets')){
    requireValid(tool.extension?.ui && validAssetList(input.assets),'面板资源清单无效');
    tool.assets=input.assets;
  }
  return tool;
}

function requireCompatibleUpgrade(current: LocalTool, incoming: LocalTool) {
  requireValid(isDeepStrictEqual(current.publisher,incoming.publisher) &&
    (!current.publisher || current.author===incoming.author),'升级不能变更签名作者、密钥或仓库');
  requireValid(!!current.connector === !!incoming.connector && !!current.script === !!incoming.script, '升级不能更改插件类型');
  requireValid(current.script === incoming.script, '升级不能更改脚本权限');
  requireValid(JSON.stringify(current.extension) === JSON.stringify(incoming.extension), '升级不能更改运行方式或扩展配置');
  requireValid(current.connector?.driver === incoming.connector?.driver, '升级不能更改连接器驱动');
  if (current.connector && incoming.connector) {
    const previous = current.connector.profile;
    const next = incoming.connector.profile;
    requireValid(previous.kind === next.kind && previous.transport === next.transport, '升级不能更改连接器类型或传输方式');
    for(const field of previous.fields??[]) {
      const updated=next.fields?.find(f=>f.key===field.key);
      requireValid(updated?.type===field.type,'升级不能删除或改变连接器字段类型，请核对 '+field.key);
    }
    const missing = previous.capabilities.filter(cap => !next.capabilities.includes(cap));
    requireValid(!missing.length, '升级不能移除现有连接器能力：' + missing.join('、'));
  }
}

export function parsePublishManifest(m: Record<string, unknown>, code?: Buffer, panel?: Buffer, archiveHash?: string): LocalTool {
  if(isRecord(m) && Object.hasOwn(m,'publisher')){
    requireValid(m.kind==='tool' && !!archiveHash,'作者签名仅限完整的工具包');
  }
  requireValid(isRecord(m) && m.schemaVersion === '1.3', '请使用 1.3 版插件清单');
  onlyKeys(m, MANIFEST_KEYS, '插件清单');
  const { extension, ...metadata } = m;
  requireValid(isRecord(extension) && isRecord(extension.runtime), '缺少 extension.runtime 声明');
  const { runtime } = extension;
  const { type } = runtime;
  const connector = type === 'connector' || type === 'protocol';
  const mysql = type === 'binlog-filter' || type === 'binlog';
  requireValid(m.kind === (connector ? 'connector' : 'tool'), '插件类型与运行方式不符');
  requireValid(Array.isArray(m.targets),'请提供 targets');
  if(mysql || connector) requireValid(mysql ? m.targets.length === 1 && m.targets[0] === 'mysql' : !m.targets.length,
    mysql ? '工具仅支持 MySQL 连接' : '连接器 targets 必须为空数组');
  requireValid(Array.isArray(m.permissions), '请提供 permissions');
  if (type === 'connector' || mysql) {
    onlyKeys(extension, ['runtime', 'ui', 'ai'], 'extension');
    requireValid(extension.ui === false && extension.ai === false && panel === undefined, '该插件不允许申请面板和 AI 权限');
    if (type === 'connector') {
      requireValid(!m.permissions.length, '连接器的 permissions 必须为空数组');
      requireValid(archiveHash && SHA256.test(archiveHash) && code && code.length && !code.includes(0),
        '请安装包含 driver.cjs 的签名连接器包，已停止支持旧的声明式连接器');
      try { requireValid(new TextDecoder('utf-8',{fatal:true}).decode(code).trim(), '空驱动'); }
      catch { throw new Error('driver.cjs 必须为非空 UTF-8 源码'); }
      onlyKeys(runtime, ['type', 'driver', 'defaultPort', 'profile'], 'runtime');
      const { driver, defaultPort, profile } = runtime;
      return validateTool({ ...metadata, filter: {}, connector: {driver, defaultPort, profile} }, true);
    }
    const permission = type === 'binlog' ? 'binlog:read:mysql' : 'connector:read:mysql';
    requireValid(m.permissions.length === 1 && m.permissions[0] === permission, '仅允许 ' + permission + ' 权限');
    if (type === 'binlog-filter') {
      onlyKeys(runtime, ['type', 'filter'], 'runtime');
      requireValid(code === undefined, '声明式筛选器禁止运行外部代码');
      return validateTool({ ...metadata, filter: runtime.filter }, true);
    }
    onlyKeys(runtime, ['type', 'entry'], 'runtime');
    requireValid(runtime.entry === 'index.mjs', 'Binlog 脚本入口必须为 index.mjs');
    requireUtf8File(code, 'index.mjs');
    return validateTool({ ...metadata, filter: {}, script: 'mysql-binlog', scriptHash: digest(code) }, true);
  }
  const config = validateExtension(extension, text(m.id, 100, 'id'));
  requireValid(JSON.stringify(m.targets)===JSON.stringify(bindingTargets(config)),
    'targets 需与连接角色的目标类型按首次出现顺序一致');
  requireValid(JSON.stringify(m.permissions) === JSON.stringify(extensionPermissions(config)), '权限清单或顺序与扩展声明不符');
  requireValid(archiveHash && SHA256.test(archiveHash), '扩展必须从完整的 .cbp 工具包安装');
  checkExtensionFiles(config, code, panel);
  return validateTool({ ...metadata, extension: config, filter: {}, script: 'extension', scriptHash: archiveHash }, true);
}

type Release = Pick<import('../../shared/types/localTools').OfficialEntry, 'id'|'version'|'sha256'>;
export function inspectRelease(entry:Release, content:Buffer) {
  const {manifest,code,panel,archiveHash}=parseCbpBytes(content,entry.sha256);
  const tool=parsePublishManifest(manifest,code,panel,archiveHash);
  requireValid(tool.id===entry.id && tool.version===entry.version,'插件身份与发行目录不一致');
  return tool;
}

export function inspectToolPackage(content: Uint8Array): LocalTool {
  const { manifest, code, panel, archiveHash } = parseCbpBytes(content);
  return parsePublishManifest(manifest, code, panel, archiveHash);
}

function samePackage(a: LocalTool, b: LocalTool) {
  if(!isDeepStrictEqual(a.publisher,b.publisher)||!isDeepStrictEqual(a.filter,b.filter))return false;
  return a.id === b.id && a.version === b.version && a.minAppVersion === b.minAppVersion && a.script === b.script && a.scriptHash === b.scriptHash
    && JSON.stringify(a.connector) === JSON.stringify(b.connector)
    && JSON.stringify(a.extension) === JSON.stringify(b.extension)
    && JSON.stringify(a.localizations)===JSON.stringify(b.localizations) && JSON.stringify(a.assets)===JSON.stringify(b.assets)
    && a.name === b.name && a.description === b.description && a.author === b.author;
}

function atomicWrite(path: string, content: string | Buffer) {
  const tmp = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 });
    renameSync(tmp, path);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* No temporary file was created. */ }
    throw error;
  }
}

export class LocalToolStore {
  private readonly filePath: string;
  private pending?: { token: string; tool: LocalTool; expires: number; archive?: Buffer };
  private revision = 0;

  private readonly publishers: PublisherPolicy;

  constructor(private readonly directory: string,authority?:string) {
    this.publishers=new PublisherPolicy(directory,authority);
    this.filePath = join(directory, 'plugins.json');
  }

  list(): LocalTool[] {
    return this.visible(this.installed());
  }

  publisherStatus(){return this.publishers.status();}
  publisherCurrent(bytes:Buffer){return this.publishers.isCurrent(bytes);}

  previewPublisherCatalog(bytes:Buffer){
    const next=this.publishers.assess(bytes);
    const current=this.publishers.evaluate();
    const blocked=this.installed().filter(t=>!current(t,t.archiveHash) && next.problem(t,t.archiveHash)).map(t=>t.id);
    return {...next.status(),blocked};
  }

  applyPublisherCatalog(bytes:Buffer){
    const content=Buffer.from(bytes);
    const next=this.publishers.assess(content);
    const result=this.visible(this.installed(),(tool,digest)=>next.problem(tool,digest));
    mkdirSync(this.directory,{recursive:true});
    atomicWrite(this.publishers.file,content);
    this.pending=undefined;
    this.revision++;
    return result;
  }

  private visible(rows:Installed[],problem=this.publishers.evaluate()){

    return rows.map(item=>{
      const tool=publicTool(item);
      const reason=problem(item,item.archiveHash);
      if(reason)return {...tool,enabled:false,publisherBlock:reason};
      if(tool.publisher && !tool.script)this.verifyArchive(item);
      return tool;
    });
  }

  private installed(): Installed[] {
    if (!existsSync(this.filePath)) return [];
    try {
      requireValid(statSync(this.filePath).size <= MAX_STORE_BYTES, '配置过大');
      const rows: unknown = JSON.parse(readFileSync(this.filePath, 'utf8'));
      requireValid(Array.isArray(rows) && rows.length <= MAX_TOOLS, '配置无效');
      const ids = new Set<string>();
      return rows.map(row => {
        requireValid(isRecord(row), '配置无效');
        onlyKeys(row, [...LOCAL_FIELDS, 'archiveHash'], '配置');
        if (!isToolVersion(row.minAppVersion)) {
          throw new UnsupportedPluginIndex('plugins.json 缺少有效的 minAppVersion，无法加载旧版或无效插件。原文件已保留。请退出客户端，备份并移走 plugins 目录，再安装 1.3 契约的插件。');
        }
        const tool: Installed = validateTool(row, row.enabled);
        if (tool.script || tool.connector || tool.publisher) {
          requireValid(typeof row.archiveHash === 'string' && SHA256.test(row.archiveHash), '脚本归档摘要无效');
          requireValid(!tool.extension || tool.scriptHash === row.archiveHash, '扩展归档摘要无效');
          tool.archiveHash = row.archiveHash;
        } else {
          requireValid(row.archiveHash === undefined, '非脚本插件不能声明脚本归档');
        }
        requireValid(!ids.has(tool.id), '工具标识重复');
        ids.add(tool.id);
        return tool;
      });
    } catch (error) {
      if (error instanceof UnsupportedPluginIndex) throw error;
      throw new Error('本地工具配置 plugins.json 读取失败，请备份并检查该文件。原文件已保留。');
    }
  }

  // 归档按插件标识、版本及摘要隔离，索引中不能传入路径。
  private archivePath(tool: Installed) {
    const key = digest(JSON.stringify([tool.id, tool.version,
      tool.script, tool.scriptHash, tool.archiveHash]));
    return join(this.directory, 'script-' + key + '.cbp');
  }

  private discardArchive(tool?: Installed) {
    if (!tool?.script && !tool?.connector && !tool?.publisher) return;
    try { unlinkSync(this.archivePath(tool)); } catch { /* An unreferenced file cannot be loaded. */ }
  }

  /** 主进程专用。重新读取当前安装记录和快照，拒绝过期引用、来源变化和内容篡改。 */
  scriptSource(tool: LocalTool): string {
    requireValid(tool.script === 'mysql-binlog', '只允许读取 Binlog 版脚本源码');
    return this.readArchive(tool).code!.toString('utf8');
  }

  extensionFiles(tool: LocalTool): { code?: Buffer; panel?: string;assets:Map<string,Buffer> } {
    requireValid(tool.script === 'extension' && tool.extension, '只允许读取 1.3 扩展文件');
    const { code, panel, assets } = this.readArchive(tool);
    return { code, assets, panel: panel?.toString('utf8') };
  }

  driverSource(tool: LocalTool): Buffer {
    requireValid(tool.connector && !tool.script, '需要签名连接器');
    return this.readArchive(tool).code!;
  }

  private readArchive(tool: LocalTool) {
    const current = this.installed().find(entry => entry.id === tool.id);
    requireValid((current?.script || current?.connector) && current.enabled && tool.enabled
      && Object.keys(tool).every(key => LOCAL_FIELDS.includes(key))
      && isRecord(tool.filter) && Object.keys(tool.filter).length === 0
      && samePackage(current, tool),
      '脚本插件已变更、停用或卸载，请重新打开');
    requireAppVersion(current.minAppVersion);
    this.publishers.require(current,current.archiveHash);
    return this.verifyArchive(current);
  }

  verifyPackage(id:string,version:string) {
    const current=this.installed().find(item=>item.id===id);
    requireValid(current && current.version===version && (current.connector || current.script || current.publisher),'插件版本已变化或没有可核验的归档。');
    this.publishers.require(current,current.archiveHash);
    const {archiveHash:sha256}=this.verifyArchive(current);
    const official=releases.plugins.some(entry=>entry.id===id && entry.version===version && entry.sha256===sha256);
    if(current.publisher)return {sha256,signed:true,publisher:current.publisher,source:'作者签名有效，已匹配审核发行目录'};
    return {sha256,signed:!!current.connector,source:official?'与官方发行目录完全一致':'本地安装，未匹配本版发行目录'};
  }

  private verifyArchive(current: Installed) {
    const path = this.archivePath(current);
    try {
      const file = lstatSync(path);
      requireValid(file.isFile() && file.size > 0 && file.size <= MAX_PACKAGE, '脚本归档无效');
      const { manifest, code, panel, assets, archiveHash } = parseCbpBytes(readFileSync(path), current.archiveHash);
      requireValid(samePackage(current, parsePublishManifest(manifest, code, panel, archiveHash)), '脚本清单不匹配');
      return { code, panel, assets, archiveHash };
    } catch {
      throw new Error(current.connector ? '连接器快照缺失或签名无效，请重新安装该插件' : '脚本快照缺失或校验失败，请重新安装该插件');
    }
  }

  async preview(filePath: string, expectedSha256?: string): Promise<ToolPreview> {
    const revision = ++this.revision;
    this.pending = undefined;
    const { manifest, code, panel, archiveHash, content } = await readLocalPackage(filePath, expectedSha256);
    const tool = parsePublishManifest(manifest, code, panel, archiveHash);
    requireValid(revision === this.revision, '工具列表已变化，请重新选择工具包');
    return this.review(tool, content);
  }

  cancelPreview() {
    this.revision++;
    this.pending=undefined;
  }

  reviewOfficial(entry:Release, bytes:Buffer) {
    this.cancelPreview();
    return this.review(inspectRelease(entry,bytes),bytes);
  }

  /** 供安装前二次核对使用，调用方不能通过修改返回值改变已确认的快照。 */
  pendingPlugin(token: string): LocalTool | undefined {
    const pending = this.pending;
    if (pending && pending.token === token && Date.now() < pending.expires) {
      return structuredClone(pending.tool);
    }
  }

  private review(tool: LocalTool, content?: Uint8Array): ToolPreview {
    this.publishers.require(tool,content?digest(Buffer.from(content)):undefined);
    requireAppVersion(tool.minAppVersion);
    const rows = this.list();
    const installed = rows.find(t => t.id === tool.id);
    const notices: string[] = [];
    if (installed) {
      requireCompatibleUpgrade(installed, tool);
      requireValid(newer(tool.version, installed.version), '请提供高于当前版本 ' + installed.version + ' 的工具包');
      tool.enabled = installed.publisherBlock ? this.installed().find(t=>t.id===tool.id)!.enabled : installed.enabled;
      if (tool.author !== installed.author) notices.push('作者信息与已安装版本不同，请确认来源。');
      if (!tool.enabled) notices.push('更新后仍会保持停用。');
      const added = tool.connector?.profile.capabilities.filter(cap => !installed.connector?.profile.capabilities.includes(cap));
      if (added?.length) notices.push('新增连接器能力：' + added.join('、') + '。');
      const extra=tool.connector?.profile.fields?.filter(f=>!installed.connector?.profile.fields?.some(old=>old.key===f.key));
      if(extra?.length)notices.push('新增连接器字段 '+extra.map(f=>f.label+(f.type==='file'?'（本机文件，路径加密）':
        f.type==='password'?'（凭据）':'')).join('、')+'。');
      const changedActions=tool.connector?.profile.actions?.filter(action=>
        !isDeepStrictEqual(action,installed.connector?.profile.actions?.find(a=>a.id===action.id)));
      if(changedActions?.length)notices.push('新增或变更连接器操作 '+changedActions.map(a=>a.label).join('、')+'。');
      if(!isDeepStrictEqual(tool.connector?.profile.filesystems,installed.connector?.profile.filesystems))
        notices.push('文件服务或权限发生变化，请重新核对目录和读写范围。');
      const [candidate] = pluginCatalog([{ ...tool, enabled: true }, ...rows.filter(item => item.id !== tool.id)]);
      if (!candidate.available) notices.push('更新后暂时无法运行。' + candidate.reason);
      const affected = rows.filter(parent => parent.extension?.runtime.type === 'pipeline' &&
        parent.extension.runtime.steps.some(step => step.id === installed.id && step.version === installed.version));
      if (affected.length) notices.push('升级后下列组合工具将缺少 v' + installed.version + ' 依赖，请先核对可用版本。' +
        affected.map(parent => parent.name).join('、'));
    } else {
      requireValid(rows.length < MAX_TOOLS, '本地工具数量已达上限');
    }
    const token = randomUUID();
    const archive = (tool.script || tool.connector || tool.publisher) && content ? Buffer.from(content) : undefined;
    this.pending = { token, tool, expires: Date.now() + PREVIEW_TTL, archive };
    return { token, tool: structuredClone(tool), packageHash:archive && digest(archive), warning: notices.join(' ') || undefined };
  }

  install(token: string): LocalTool[] {
    const pending = this.pending;
    requireValid(pending && pending.token === token && Date.now() < pending.expires, '预览已失效，请重新选择工具包');
    this.pending = undefined;
    requireAppVersion(pending.tool.minAppVersion);
    this.publishers.require(pending.tool,pending.archive && digest(pending.archive));
    const rows = this.installed();
    const current = rows.find(t => t.id === pending.tool.id);
    if (current) {
      requireCompatibleUpgrade(current, pending.tool);
      requireValid(newer(pending.tool.version, current.version), '已安装版本发生变化，请重新导入');
      pending.tool.enabled = current.enabled;
    }
    const next: Installed = pending.tool;
    if (next.script || next.connector || next.publisher) {
      requireValid(pending.archive && samePackage(next, inspectToolPackage(pending.archive)),
        '脚本快照与预览不一致');
      next.archiveHash = digest(pending.archive);
      mkdirSync(this.directory, { recursive: true });
      atomicWrite(this.archivePath(next), pending.archive);
    }
    // 归档先就绪，再用一次索引替换提交新版本。写入失败时旧版本和原包均保留。
    try {
      const result = this.persist([next, ...rows.filter(t => t.id !== next.id)]);
      this.discardArchive(current);
      return result;
    } catch (error) {
      this.discardArchive(next);
      throw error;
    }
  }

  setEnabled(id: string, enabled: boolean): LocalTool[] {
    requireValid(typeof enabled === 'boolean', '工具启用状态无效');
    const rows = this.installed();
    const tool = rows.find(t => t.id === id);
    requireValid(tool, '本地工具不存在');
    if (enabled) requireAppVersion(tool.minAppVersion);
    if(enabled)this.publishers.require(tool,tool.archiveHash);
    tool.enabled = enabled;
    return this.persist(rows);
  }

  uninstall(id: string): LocalTool[] {
    const rows = this.installed();
    const current = rows.find(t => t.id === id);
    requireValid(current, '本地工具不存在');
    const result = this.persist(rows.filter(t => t.id !== id));
    this.discardArchive(current);
    return result;
  }

  private persist(rows: Installed[]): LocalTool[] {
    const result=this.visible(rows);
    const json = JSON.stringify(rows, null, 2);
    requireValid(rows.length <= MAX_TOOLS && Buffer.byteLength(json) <= MAX_STORE_BYTES, '本地工具配置已达上限');
    mkdirSync(this.directory, { recursive: true });
    atomicWrite(this.filePath, json);
    this.pending = undefined;
    this.revision++;
    return result;
  }
}

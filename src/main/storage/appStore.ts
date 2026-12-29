import {approvedVersion} from '../sync/scope';
import {describeExtras,panelStamp,type SyncSources} from '../sync/extras';
import {currentFile,commitRestore,recoverRestore} from '../sync/restoreBatch';
import {snapshot,merge,localCatalog,archiveCatalog,validReceipts,type SyncReceipt,type Snapshot} from '../sync/snapshot';
import {validSchedule,openSchedule,sealSchedule,type StoredSchedule} from '../sync/schedule';
import {validDavProfiles,sealDav,resolveDav,openDav,davProfile,type StoredDav} from '../sync/davProfiles';
import type {SavedDav,WebDavDestination} from '../../shared/types/sync';
import {validS3Profiles,resolveS3,sealS3,type StoredS3} from '../sync/s3';
import {validSnippetProfiles,resolveSnippet,sealSnippet,withSnippet,sameSite,snippetKey,type StoredSnippet} from '../sync/snippetProfiles';
import type {SnippetDestination,SnippetRef} from '../../shared/types/sync';
import type {SyncScope,SyncInterval,ScheduledDestination,S3Destination,SchedulePause} from '../../shared/types/sync';
import {validPluginLocale} from '../../shared/plugins/localization';
import {isNetworkRef,openProfile,routeProfiles,sealProfile,validProfiles,type StoredProfile} from './networkProfiles';
import type {NetworkDraft,NetworkProfile} from '../../shared/types/network';
import type {NetworkRoute,NetworkRef,EnvTag} from '../../shared/types/connection';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import type { ConnectionConfig, ConnectionGroup, DriverField } from '../../shared/types/connection';
import type { AppSettings, HistoryEntry, SavedSnippet } from '../../shared/types/workspace';
import { DEFAULT_GROUPS, isLabelName, labelKey, normalizeTagNames } from '../../shared/utils/connectionLabels';
import { assertLocalSource, isConnection, isConnectionGroup, parseConnectionExport } from './exportConnection';
import { CryptoStore } from '../security/cryptoStore';
import { pinRevision, validObjectPins, type StoredObjectPin } from './objectPins';
import { csvTargetKey, validCsvTasks, type StoredCsvTask } from './csvTasks';
import {
  updateActivityArchive, validActivityArchives, type ArchiveCommand, type ArchiveScope, type StoredActivityArchive,
} from './activityArchive';
import {
  transferRecoveryLimit, validTransferRecoveries, validTransferRecovery, type StoredTransferRecovery,
} from './transferRecovery';
import { sqlObjectKey, validObjectIdentity, type LocalObjectPin, type SqlObjectIdentity } from '../../shared/types/objectPins';
import {
  type StoredConnection, isStoredConnection, openConnection, removeCredentials, sealConnection, viewConnection,
  jumpOwner, resolveJump,
} from './connectionVault';

interface PersistedState {
  syncReceipts?:SyncReceipt[];
  syncSchedule?:StoredSchedule;
  snippetProfiles?:StoredSnippet[];
  s3Profiles?:StoredS3[];
  davProfiles?:StoredDav[];
  networkProfiles?:StoredProfile[];
  csvTasks?: StoredCsvTask[];
  objectPins?: StoredObjectPin[];
  transferRecoveries?: StoredTransferRecovery[];
  activityArchives?: StoredActivityArchive[];
  version: number;
  connections: StoredConnection[];
  groups: ConnectionGroup[];
  tagNames: string[];
  history: HistoryEntry[];
  snippets: SavedSnippet[];
  settings: AppSettings;
}

const DEFAULT_SETTINGS: AppSettings = {
  theme: 'light',
  defaultPageSize: 100,
  fontSize: 13,
  confirmBeforeDestructive: true,
};

const STORE_VERSION = 2;
const MAX_HISTORY_ENTRIES = 300;

function validSettings(settings: AppSettings): boolean {
  return !!settings && Object.keys(settings).every(key => key === 'sidebarWidth' || key === 'pluginLocale' || Object.hasOwn(DEFAULT_SETTINGS, key)) &&
    (settings.sidebarWidth===undefined || (Number.isInteger(settings.sidebarWidth) && settings.sidebarWidth>=210 && settings.sidebarWidth<=480)) &&
    (!Object.hasOwn(settings,'pluginLocale') || validPluginLocale(settings.pluginLocale)) &&
    ['light', 'dark'].includes(settings.theme) && Number.isFinite(settings.fontSize) &&
    Number.isFinite(settings.defaultPageSize) && typeof settings.confirmBeforeDestructive === 'boolean';
}

function validGroup(group: ConnectionGroup): boolean {
  return isConnectionGroup(group) && Object.keys(group).every(key => ['id', 'name', 'order', 'color'].includes(key));
}

function prepareConnection(config: ConnectionConfig, tagNames: Set<string>): ConnectionConfig {
  const now = new Date().toISOString();
  const record: ConnectionConfig = {
    ...config,
    id: config.id || uuidv4(),
    createdAt: config.createdAt || now,
    updatedAt: now,
  };
  if (record.tags !== undefined) {
    record.tags = normalizeTagNames(record.tags, [...tagNames]);
    for (const tag of record.tags) tagNames.add(tag);
  }
  assertLocalSource(record);
  if (!isConnection(record)) throw new Error('连接配置格式无效。');
  return structuredClone(record);
}

export class AppStore {
  private readonly filePath: string;
  private readonly crypto: CryptoStore;
  private current?: PersistedState;
  private changeCount=0;
  private syncSources?:SyncSources;
  attachSyncSources(sources:SyncSources){
    this.syncSources=sources;
    this.changeCount++;
  }
  get syncRevision(){
    return this.changeCount+(this.syncSources?.agent.syncRevision??0)+(this.syncSources?.storage.syncRevision??0);
  }

  suspend(): void { this.changeCount++; this.current = undefined; }

  resume(): void {
    if (this.crypto.status().locked) throw new Error('应用已锁定。');
    if (this.current) return;
    if (!fs.existsSync(this.filePath)) throw new Error('工作台文件缺失，无法恢复会话。');
    recoverRestore(path.dirname(this.filePath),this.crypto);
    this.current = this.load();
  }

  // In-flight background tasks may outlive the window or lock event.
  private get state(): PersistedState {
    if (!this.current || this.crypto.status().locked) throw new Error('应用已锁定。');
    return this.current;
  }

  constructor(baseDir: string, cryptoStore: CryptoStore) {
    this.filePath = path.join(baseDir, 'nexusdb-store.json');
    this.crypto = cryptoStore;
    if (!fs.existsSync(baseDir)) {
      fs.mkdirSync(baseDir, { recursive: true });
    }
    recoverRestore(baseDir,this.crypto);
    this.current = this.load();
  }

  private load(): PersistedState {
    if (!fs.existsSync(this.filePath)) {
      const initial: PersistedState = {
        version: STORE_VERSION,
        connections: [],
        groups: DEFAULT_GROUPS.map(group => ({ ...group })),
        tagNames: [],
        history: [],
        snippets: [],
        settings: { ...DEFAULT_SETTINGS },
      };
      this.persist(initial);
      return initial;
    }

    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(this.crypto.openWorkspace(raw)) as PersistedState;
      if (parsed?.version !== STORE_VERSION ||
          !Object.keys(parsed).every(key => ['version', 'connections', 'groups', 'tagNames', 'history', 'snippets',
            'syncReceipts', 'syncSchedule', 'snippetProfiles', 's3Profiles', 'davProfiles', 'networkProfiles', 'settings', 'objectPins', 'transferRecoveries', 'activityArchives', 'csvTasks'].includes(key)) ||
          !validReceipts(parsed.syncReceipts) ||
          !validSchedule(parsed.syncSchedule) ||
          !validSnippetProfiles(parsed.snippetProfiles) ||
          !validS3Profiles(parsed.s3Profiles) ||
          !validDavProfiles(parsed.davProfiles) ||
          (parsed.syncSchedule?.davProfileId&&!parsed.davProfiles?.some(p=>p.id===parsed.syncSchedule!.davProfileId&&p.url===parsed.syncSchedule!.location)) ||
          !validProfiles(parsed.networkProfiles) ||
          !Array.isArray(parsed.connections) ||
          !parsed.connections.every(isStoredConnection) ||
          !validObjectPins(parsed.objectPins, parsed.connections) ||
          !validTransferRecoveries(parsed.transferRecoveries, parsed.connections) ||
          !validCsvTasks(parsed.csvTasks, parsed.connections) ||
          !validActivityArchives(parsed.activityArchives, parsed.connections) ||
          new Set(parsed.connections.map(c => c.config.id)).size !== parsed.connections.length ||
          !Array.isArray(parsed.groups) ||
          !parsed.groups.every(validGroup) ||
          !Array.isArray(parsed.tagNames) || !parsed.tagNames.every(isLabelName) ||
          !Array.isArray(parsed.history) || !Array.isArray(parsed.snippets) ||
          !validSettings(parsed.settings)) {
        throw new Error('工作台配置格式无效');
      }
      return parsed;
    } catch {
      throw new Error('无法读取 nexusdb-store.json，配置格式无效或凭据解密失败，原文件已保留。');
    }
  }

  reseal(): void {
    this.persist(this.state);
  }

  private persist(nextState: PersistedState): void {
    const sealed = this.crypto.sealWorkspace(JSON.stringify(nextState));
    const tmpPath = `${this.filePath}.${uuidv4()}.tmp`;
    try {
      fs.writeFileSync(tmpPath, sealed, { encoding: 'utf8', mode: 0o600, flag: 'wx', flush: true });
      fs.renameSync(tmpPath, this.filePath);
    } catch (error) {
      fs.rmSync(tmpPath, { force: true });
      throw error;
    }
  }

  listNetworkProfiles():NetworkProfile[] {
    const {networkProfiles=[],connections}=this.state;
    return networkProfiles.map(({credential,...config})=>({
      ...config,ready:config.auth==='none'||!!credential,
      uses:connections.filter(c=>Array.isArray(c.config.route) && c.config.route.some(r=>r.id===config.id)).length,
    }));
  }

  saveNetworkProfile(draft:NetworkDraft):NetworkProfile {
    const profiles=this.state.networkProfiles??[];
    const next=sealProfile(this.crypto,draft,profiles);
    const networkProfiles=draft.replace?profiles.map(p=>p.id===next.id?next:p):[...profiles,next];
    if(!validProfiles(networkProfiles))throw Error('同一环境下配置名称不能重复，最多保存 128 项。');
    this.commit({...this.state,networkProfiles});
    return this.listNetworkProfiles().find(p=>p.id===next.id)!;
  }

  deleteNetworkProfile(ref:NetworkRef){
    const target=this.listNetworkProfiles().find(p=>isNetworkRef(ref) && p.id===ref.id && p.revision===ref.revision);
    if(!target)throw Error('网络配置已变化，请刷新。');
    if(target.uses)throw Error('仍有连接引用此网络配置，请先解除引用。');
    this.commit({...this.state,networkProfiles:this.state.networkProfiles!.filter(p=>p.id!==ref.id)});
  }

  openNetworkRoute(route:NetworkRoute|undefined,env:EnvTag){
    return routeProfiles(route,env,this.state.networkProfiles??[]).map(p=>openProfile(this.crypto,p));
  }

  getConnections(): ConnectionConfig[] {
    return this.state.connections.map(viewConnection);
  }

  getConnectionById(id: string): ConnectionConfig | undefined {
    const found = this.state.connections.find(c => c.config.id === id);
    return found && viewConnection(found);
  }

  resolveConnection(config: ConnectionConfig): ConnectionConfig {
    routeProfiles(config.route,config.env,this.state.networkProfiles??[]);
    const prior = this.state.connections.find(c => c.config.id === config.id);
    const opened = openConnection(this.crypto, config, prior);
    const owner = jumpOwner(opened, this.state.connections);
    return owner ? resolveJump(this.crypto, opened, owner) : opened;
  }

  duplicateConnection(id: string): ConnectionConfig {
    const found = this.state.connections.find(c => c.config.id === id);
    if (!found) throw new Error('找不到要复制的连接。');
    const duplicate = structuredClone(found);
    delete duplicate.config.sshForward;
    if (duplicate.config.ssh.share) {
      delete duplicate.config.ssh.share;
      delete duplicate.config.ssh.shareId;
    }
    const now = new Date().toISOString();
    duplicate.config = {
      ...duplicate.config, id: uuidv4(), name: found.config.name + ' (副本)', createdAt: now, updatedAt: now,
    };
    this.commit({ ...this.state, connections: [...this.state.connections, duplicate] });
    return viewConnection(duplicate);
  }

  clearCredentials(): void {
    const networkProfiles=this.state.networkProfiles?.map(({credential,...p})=>({...p,revision:uuidv4()}));
    const snippetProfiles=this.state.snippetProfiles?.map(({credential,...ref})=>ref);
    this.commit({ ...this.state,networkProfiles,snippetProfiles,s3Profiles:undefined,davProfiles:undefined,syncSchedule:undefined, connections: this.state.connections.map(removeCredentials) });
  }

  getTagNames(): string[] {
    return [...this.state.tagNames];
  }

  // Keep the in-memory catalog unchanged if encryption, writing or replacing the file fails.
  private commit(next: PersistedState): void {
    this.persist(next);
    this.current = next;
    this.changeCount++;
  }

  syncCatalog(){return localCatalog(this.state,this.crypto,this.syncSources);}
  archiveCatalog(data:Snapshot,reading?:StoredSnippet){return archiveCatalog(data,this.state,this.crypto,this.syncSources,reading);}
  describeExtras(data:Snapshot){return describeExtras(data,this.syncSources);}
  panelStamp(scope:SyncScope){return panelStamp(scope.panels,this.syncSources);}

  syncSnapshot(scope:SyncScope){return snapshot(this.state,scope,this.crypto,this.syncSources);}

  lastSync(target:string){return this.state.syncReceipts?.find(r=>r.target===target)?.digest;}

  private receipts(receipt:SyncReceipt){
    const rows=[receipt,...(this.state.syncReceipts??[]).filter(r=>r.target!==receipt.target)].slice(0,128);
    if(!validReceipts(rows))throw Error('同步记录无效。');
    return rows;
  }

  davProfiles(){
    return (this.state.davProfiles??[]).map(p=>davProfile(this.crypto,p));
  }

  resolveDav(d:SavedDav){
    return resolveDav(this.crypto,this.state.davProfiles??[],d);
  }

  saveDav(d:WebDavDestination){
    const saved=sealDav(this.crypto,d);
    const rows=this.state.davProfiles??[];
    for(const p of rows){
      if(p.url!==saved.url)continue;
      const existing=openDav(this.crypto,p);
      if(existing.username!==d.username)continue;
      if(existing.secret!==d.secret)throw Error('本机已有不同的应用密码，请核对后移除旧记录。');
      return davProfile(this.crypto,p);
    }
    const davProfiles=[saved,...rows];
    if(!validDavProfiles(davProfiles))throw Error('WebDAV 最多保留 32 个账号，请先移除不用的记录。');
    const view=davProfile(this.crypto,saved);
    this.commit({...this.state,davProfiles});
    return view;
  }

  forgetDav(id:string){
    const rows=this.state.davProfiles??[];
    if(!rows.some(p=>p.id===id))throw Error('WebDAV 账号已变化，请重新打开。');
    const job=this.state.syncSchedule;
    this.commit({...this.state,davProfiles:rows.filter(p=>p.id!==id),
      syncSchedule:job?.davProfileId===id?undefined:job});
  }

  s3Profiles(){
    return (this.state.s3Profiles??[]).map(({credential,...p})=>p);
  }

  resolveS3(d:S3Destination){
    return resolveS3(this.crypto,this.state.s3Profiles??[],d);
  }

  saveS3(d:S3Destination){
    const saved=sealS3(this.crypto,d);
    const items=[saved,...(this.state.s3Profiles??[])];
    if(!validS3Profiles(items))throw Error('S3 存储配置最多保留 32 个，请先移除不用的配置。');
    this.commit({...this.state,s3Profiles:items});
    const {credential,...profile}=saved;
    return profile;
  }

  forgetS3(id:string){
    const items=this.state.s3Profiles??[];
    if(!items.some(p=>p.id===id))throw Error('S3 配置已变化，请重新打开。');
    const job=this.state.syncSchedule;
    this.commit({...this.state,s3Profiles:items.filter(p=>p.id!==id),
      syncSchedule:job?.s3?.id===id?undefined:job});
  }

  snippetProfiles(){
    return (this.state.snippetProfiles??[]).map(({credential,...ref})=>({...ref,hasToken:!!credential}));
  }

  resolveSnippet(dest:SnippetDestination,send:boolean){
    return resolveSnippet(this.crypto,this.state.snippetProfiles??[],dest,send);
  }

  prepareSnippet(dest:SnippetDestination){return sealSnippet(this.crypto,dest);}

  forgetSnippet(ref:SnippetRef){
    const profiles=this.state.snippetProfiles??[];
    const saved=profiles.find(item=>ref&&sameSite(item,ref)&&item.id===ref.id);
    if(!saved)throw Error('片段记录已变化，请重新打开。');
    const target=snippetKey(saved);
    this.commit({...this.state,snippetProfiles:profiles.filter(item=>item!==saved),
      syncReceipts:this.state.syncReceipts?.filter(r=>r.target!==target)});
  }

  get syncSchedule(){return this.state.syncSchedule && {...this.state.syncSchedule};}

  prepareSchedule(dest:ScheduledDestination,password:string,minutes:SyncInterval,scope:SyncScope,data:Snapshot,davProfileId?:string){
    return sealSchedule(this.crypto,dest,password,minutes,scope,data,davProfileId);
  }

  openSchedule(id:string){
    const job=this.state.syncSchedule;
    if(!job || job.id!==id || job.paused)throw Error('定时上传已变化，请重新打开。');
    return openSchedule(this.crypto,job);
  }

  stopSchedule(id:string,paused?:SchedulePause){
    const job=this.state.syncSchedule;
    if(!job || job.id!==id)throw Error('定时上传已变化，请重新打开。');
    this.commit({...this.state,syncSchedule:paused?{...job,paused}:undefined});
  }

  recordSync(receipt:SyncReceipt,{schedule,snippet}:{schedule?:StoredSchedule;snippet?:StoredSnippet}={}){
    const snippetProfiles=withSnippet(this.state.snippetProfiles,snippet);
    if(schedule && (!validSchedule(schedule)||schedule.target!==receipt.target))throw Error('定时上传配置无效。');
    const previous=this.state.syncSchedule;
    // A manual upload to this exact target supersedes the scheduled scope and credentials.
    const syncSchedule=schedule??(previous?.target===receipt.target?undefined:previous);
    this.commit({...this.state,syncSchedule,snippetProfiles,syncReceipts:this.receipts(receipt)});
  }

  previewSnapshot(data:Snapshot,reading?:StoredSnippet){return merge(this.state,data,this.crypto,this.syncSources,reading).plan;}

  mergeSnapshot(data:Snapshot,receipt?:(SyncReceipt & {partial:boolean}),snippet?:StoredSnippet){
    const {plan,patch,scope,changes}=merge(this.state,data,this.crypto,this.syncSources,snippet);
    const syncReceipts=!receipt?this.state.syncReceipts:receipt.partial?
      this.state.syncReceipts?.filter(r=>r.target!==receipt.target):
      this.receipts({target:receipt.target,digest:approvedVersion(receipt.digest,scope)});
    // Never automatically forward newly restored data to a previously approved endpoint.
    const previous=this.state.syncSchedule;
    const snippetProfiles=withSnippet(patch.snippetProfiles??this.state.snippetProfiles,snippet);
    const next:PersistedState={...this.state,...patch,snippetProfiles,syncReceipts,
      syncSchedule:previous?{...previous,paused:'restored'}:undefined};
    const previousFile=currentFile(this.filePath);
    if(!previousFile||this.crypto.openWorkspace(previousFile)!==JSON.stringify(this.state))
      throw Error('本机工作台文件已变化，已保留原文件。请重新载入。');
    const sealed=this.crypto.sealWorkspace(JSON.stringify(next));
    commitRestore(path.dirname(this.filePath),this.crypto,previousFile,sealed,changes);
    this.current=next;
    this.changeCount++;
    return plan;
  }

  saveConnection(config: ConnectionConfig, groupName?: string, fields?:DriverField[]): ConnectionConfig {
    const groups = [...this.state.groups];
    const tags = new Set(this.state.tagNames);
    const record = prepareConnection(config, tags);
    if (groupName === '') {
      record.groupId = undefined;
    } else if (groupName !== undefined) {
      if (!isLabelName(groupName)) throw new Error('分组名称不能为空或包含控制字符。');
      let group = groups.find(g => labelKey(g.name) === labelKey(groupName));
      if (!group) {
        const order = groups.reduce((next, g) => Math.max(next, g.order + 1), 0);
        group = { id: uuidv4(), name: groupName.trim(), color: '#818CF8', order };
        groups.push(group);
      }
      record.groupId = group.id;
    }
    const connections = [...this.state.connections];
    const idx = connections.findIndex(c => c.config.id === record.id);
    const stored = sealConnection(this.crypto, record, connections[idx], fields);
    jumpOwner(stored.config, connections);
    routeProfiles(stored.config.route,stored.config.env,this.state.networkProfiles??[]);
    if (idx >= 0) connections[idx] = stored;
    else connections.push(stored);
    this.commit({ ...this.state, connections, groups, tagNames: [...tags] });
    return viewConnection(stored);
  }

  importConnections(raw: string): number {
    const file = parseConnectionExport(raw);
    const groups = [...this.state.groups];
    const groupIds = new Map<string, string>();
    for (const item of file.groups) {
      if (groupIds.has(item.id)) throw new Error('导入文件中的分组编号重复。');
      const found = groups.find(g => labelKey(g.name) === labelKey(item.name));
      const id = found?.id ?? (groups.some(g => g.id === item.id) ? uuidv4() : item.id);
      if (!found) groups.push({ id, name: item.name.trim(), color: item.color, order: item.order });
      groupIds.set(item.id, id);
    }
    const tags = new Set(this.state.tagNames);
    const imported = file.connections.map(item => {
      const groupId = item.groupId && groupIds.get(item.groupId);
      if (item.groupId && !groupId) throw new Error('导入文件缺少连接引用的分组。');
      return sealConnection(this.crypto, prepareConnection({ ...item, id: uuidv4(), groupId }, tags));
    });
    this.commit({ ...this.state, connections: [...this.state.connections, ...imported], groups, tagNames: [...tags] });
    return imported.length;
  }

  deleteConnection(id: string): void {
    if (this.state.connections.some(c => c.config.ssh.sharedFrom === id)) {
      throw new Error('请先在其他连接中解除对这台共享跳板机的引用。');
    }
    this.commit({ ...this.state, connections: this.state.connections.filter(c => c.config.id !== id),
      csvTasks: this.state.csvTasks?.filter(task=>task.target.connectionId!==id),
      activityArchives: this.state.activityArchives?.filter(entry => entry.connectionId !== id),
      transferRecoveries: this.state.transferRecoveries?.filter(record => !record.entries.some(({ item }) =>
        item.source.connectionId === id || item.target.connectionId === id)),
      objectPins: this.state.objectPins?.filter(p => p.connectionId !== id) });
  }

  activityArchive(scope: ArchiveScope, command: ArchiveCommand) {
    const state = this.state;
    const { next, view } = updateActivityArchive(state.activityArchives ?? [], state.connections, scope, command);
    if (next) this.commit({ ...state, activityArchives: next });
    return view;
  }

  connectionRevision(id: string): string {
    return pinRevision(this.state.connections, id);
  }

  csvTask(target:StoredCsvTask['target']) {
    const key=csvTargetKey(target);
    return structuredClone(this.state.csvTasks?.find(task=>csvTargetKey(task.target)===key));
  }

  changeCsvTask(target:StoredCsvTask['target'],revision:string|undefined,value?:StoredCsvTask) {
    const state=this.state,key=csvTargetKey(target);
    if (this.csvTask(target)?.revision!==revision || (!value && !revision)) throw Error('续做任务已变化。');
    const next=(state.csvTasks??[]).filter(task=>csvTargetKey(task.target)!==key);
    if (value) {
      if (csvTargetKey(value.target)!==key) throw Error('续做目标不一致。');
      next.unshift(structuredClone(value));
    }
    if (!validCsvTasks(next,state.connections)) throw Error('CSV 续做任务无效或已达上限。');
    this.commit({...state,csvTasks:next});
  }

  listTransferRecoveries(): StoredTransferRecovery[] {
    return structuredClone(this.state.transferRecoveries ?? []);
  }

  saveTransferRecovery(value: StoredTransferRecovery, previousRevision?: string): void {
    const state = this.state;
    const record = structuredClone(value);
    if (!validTransferRecovery(record, state.connections)) throw Error('传输续做记录格式、关联连接或大小无效。');
    const records = state.transferRecoveries ?? [];
    const current = records.find(r => r.id.toLowerCase() === record.id.toLowerCase());
    if (current?.revision !== previousRevision || (current && (current.id !== record.id ||
        current.revision.toLowerCase() === record.revision.toLowerCase()))) {
      throw Error('传输续做记录已变化，请刷新后重试。');
    }
    if (!current && records.length >= transferRecoveryLimit) throw Error('最多保留 20 条传输续做记录，请先移除不再需要的记录。');
    this.commit({ ...state, transferRecoveries: [record, ...records.filter(r => r !== current)] });
  }

  removeTransferRecovery(id: string, revision: string): void {
    const records = this.state.transferRecoveries ?? [];
    const current = records.find(r => r.id === id && r.revision === revision);
    if (!current) throw Error('传输续做记录已变化，请刷新后重试。');
    this.commit({ ...this.state, transferRecoveries: records.filter(r => r !== current) });
  }

  getObjectPins(connectionId: string): LocalObjectPin[] {
    const revision = pinRevision(this.state.connections, connectionId);
    return (this.state.objectPins ?? []).filter(p => p.connectionId === connectionId)
      .map(p => p.revision === revision ? { id: p.id, object: structuredClone(p.object) } : { id: p.id });
  }

  saveObjectPin(connectionId: string, object: SqlObjectIdentity) {
    if (!validObjectIdentity(object)) throw Error('固定对象格式无效。');
    if (this.getObjectPins(connectionId).some(p => p.object && sqlObjectKey(p.object) === sqlObjectKey(object))) return;
    const pin = { id: uuidv4(), connectionId, revision: pinRevision(this.state.connections, connectionId),
      object: structuredClone(object) };
    this.commit({ ...this.state, objectPins: [...(this.state.objectPins ?? []), pin] });
  }

  removeObjectPin(connectionId: string, pinId: string) {
    const pins = this.state.objectPins;
    if (!pins?.some(p => p.connectionId === connectionId && p.id === pinId)) throw Error('本机固定项不存在。');
    this.commit({ ...this.state, objectPins: pins.filter(p => p.id !== pinId) });
  }

  getGroups(): ConnectionGroup[] {
    return structuredClone(this.state.groups).sort((a, b) => a.order - b.order);
  }

  saveGroup(group: ConnectionGroup): ConnectionGroup {
    const record: ConnectionGroup = {
      ...group,
      id: group.id || uuidv4(),
    };
    if (!validGroup(record)) throw new Error('连接分组格式无效。');
    record.name = record.name.trim();
    const groups = [...this.state.groups];
    const idx = groups.findIndex(g => g.id === record.id);
    const duplicate = groups.find(g => g.id !== record.id && labelKey(g.name) === labelKey(record.name));
    if (duplicate) {
      if (idx >= 0) throw new Error('已存在同名分组。');
      return { ...duplicate };
    }
    if (idx >= 0) groups[idx] = record;
    else groups.push(record);
    this.commit({ ...this.state, groups });
    return { ...record };
  }

  deleteGroup(id: string): void {
    const groups = this.state.groups.filter((g) => g.id !== id);
    const connections = this.state.connections.map((c) =>
      c.config.groupId === id ? { ...c, config: { ...c.config, groupId: undefined } } : c
    );
    this.commit({ ...this.state, groups, connections });
  }

  getHistory(): HistoryEntry[] {
    return [...this.state.history];
  }

  addHistory(entry: Omit<HistoryEntry, 'id' | 'executedAt'>): HistoryEntry {
    const record: HistoryEntry = {
      ...entry,
      id: uuidv4(),
      executedAt: new Date().toISOString(),
    };
    const history = [record, ...this.state.history].slice(0, MAX_HISTORY_ENTRIES);
    this.commit({ ...this.state, history });
    return record;
  }

  clearHistory(): void {
    this.commit({ ...this.state, history: [] });
  }

  getSnippets(): SavedSnippet[] {
    return [...this.state.snippets];
  }

  saveSnippet(snippet: SavedSnippet): SavedSnippet {
    const now = new Date().toISOString();
    const record: SavedSnippet = {
      ...snippet,
      id: snippet.id || uuidv4(),
      createdAt: snippet.createdAt || now,
      updatedAt: now,
    };
    const snippets = [...this.state.snippets];
    const idx = snippets.findIndex(s => s.id === record.id);
    if (idx >= 0) snippets[idx] = record;
    else snippets.unshift(record);
    this.commit({ ...this.state, snippets });
    return record;
  }

  deleteSnippet(id: string): void {
    this.commit({ ...this.state, snippets: this.state.snippets.filter(s => s.id !== id) });
  }

  getSettings(): AppSettings {
    return { ...this.state.settings };
  }

  saveSettings(partial: Partial<AppSettings>): AppSettings {
    const settings = { ...this.state.settings, ...partial };
    if (!validSettings(settings)) throw new Error('工作台设置无效。');
    this.commit({ ...this.state, settings });
    return { ...this.state.settings };
  }
}

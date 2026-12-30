import type {NetworkKind,NetworkLayer} from './network';
import type {AppSettings} from './workspace';

export const preferenceKeys=['theme','sidebarWidth','fontSize','defaultPageSize','pluginLocale'] as const;
export type PreferenceKey=typeof preferenceKeys[number];
export type SyncPreferences=Partial<Pick<AppSettings,PreferenceKey>>;

export type Selection<T extends string=string>='all'|T[];
export interface SyncScope {
  models:Selection;
  modelSecrets:string[];
  serviceSecrets:string[];
  panels:string[];
  connections:Selection;
  profiles:Selection;
  connectionSecrets:string[];
  profileSecrets:string[];
  snippets:Selection;
  pins:boolean;
  settings:Selection<PreferenceKey>;
}
export const allScope=():SyncScope=>({models:'all',modelSecrets:[],serviceSecrets:[],panels:[],connections:'all',profiles:'all',connectionSecrets:[],profileSecrets:[],snippets:'all',settings:'all',pins:true});
export const initialScope=(send:boolean):SyncScope=>({...allScope(),models:send?[]:'all',profiles:send?[]:'all',snippets:send?[]:'all'});

export interface SyncModelItem {
  id:string;
  name:string;
  model:string;
  kind:string;
  baseUrl:string;
  hasKey:boolean;
}
export interface SyncPanelItem {
  id:string;
  pluginId:string;
  version:string;
  key:string;
  available:boolean;
}
export interface SyncServiceItem {
  id:string;
  name:string;
  detail:string;
  blocked?:string;
}
export interface SyncCatalog {
  services:SyncServiceItem[];
  models:SyncModelItem[];
  panels:SyncPanelItem[];
  connections:{id:string;name:string;env:string;type:string;host:string;port:number;route?:string[]|'unbound';login?:string}[];
  profiles:ProfileItem[];
  snippets:{id:string;title:string;connectionId?:string;dbType:string;updatedAt:string}[];
  settings:PreferenceKey[];
}

export interface ProfileItem {
  id:string;
  name:string;
  env:string;
  kind:NetworkKind;
  host:string;
  port:number;
  auth:NetworkLayer['auth'];
  fingerprint?:string;
  login?:string;
}

export const syncIntervals=[1,5,15,30,60,360,1440] as const;
export type SyncInterval=typeof syncIntervals[number];
export type SchedulePause='restored'|'remote'|'verify'|'credentials'|'snapshot'|'scope';
export interface SyncScheduleStatus {
  kind:ScheduledDestination['kind'];
  id:string;
  location:string;
  minutes:SyncInterval;
  scope:SyncScope;
  lastUpload:number;
  nextCheck:number;
  running:boolean;
  retry:boolean;
  paused?:SchedulePause;
}
export type ScheduleResult='deferred'|'unchanged'|'uploaded'|'paused'|'retry';
export type WebDavDestination={kind:'webdav';url:string;username:string;secret:string};
export interface DavProfile {id:string;url:string;account:string}
export interface SavedDav {kind:'savedDav';profileId:string;url:string}

export interface S3Target {
  endpoint:string;
  region:string;
  bucket:string;
  objectKey:string;
  forcePathStyle:boolean;
}
export interface S3Profile extends S3Target {id:string}
export interface S3Destination extends S3Target {
  kind:'s3';
  accessKeyId:string;
  secret:string;
  sessionToken:string;
  profileId:string;
}
export type ScheduledDestination=WebDavDestination|S3Destination;

export type SnippetProvider='github'|'gitee'|'gitlab';
export interface SnippetRef {
  provider:SnippetProvider;
  instance:string;
  id:string;
}
export interface SnippetProfile extends SnippetRef {hasToken:boolean}
export interface SnippetDestination extends SnippetRef {
  kind:'snippet';
  token:string;
  remember:boolean;
}

export type SyncDestination =
  | {kind:'file'}
  | ScheduledDestination
  | SnippetDestination;

export interface SyncRequest {
  direction:'send'|'receive';
  destination:SyncDestination|SavedDav;
  password:string;
  scope:SyncScope;
  scheduleMinutes?:SyncInterval;
}

export interface SyncCounts {
  models:number;
  modelSecrets:number;
  serviceSecrets:number;
  panels:number;
  connections:number;
  profiles:number;
  connectionSecrets:number;
  profileSecrets:number;
  groups:number;
  tags:number;
  snippets:number;
  pins:number;
}
export interface SyncPlan extends SyncCounts {
  conflicts:{kind:'connection'|'snippet'|'profile'|'model'|'panel';name:string;copy:string}[];
  skipped:number;
}
export interface SyncPreview {
  scheduleEffect?:'replace'|'remove'|'pause';
  id:string;
  location:string;
  createdAt:string;
  counts:SyncPlan;
  destinationCounts?:SyncCounts;
  settings:SyncPreferences;
  catalog?:SyncCatalog;
  partial:boolean;
  detached:number;
  unbound:number;
  profiles:ProfileItem[];
  models:SyncModelItem[];
  panels:SyncPanelItem[];
  selectionRequired:boolean;
  hostKeys:string[];
  logins:string[];
  availableLogins:number;
  items:{route?:string[];name:string;env:string;type:string;host:string;port:number}[];
  titles:string[];
}

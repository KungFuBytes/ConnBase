export type SyncDestination =
  | {kind:'file'}
  | {kind:'webdav';url:string;username:string;secret:string};

export interface SyncRequest {
  direction:'send'|'receive';
  destination:SyncDestination;
  password:string;
  includeSql:boolean;
  applySettings:boolean;
}

export interface SyncCounts {
  connections:number;
  groups:number;
  tags:number;
  snippets:number;
  pins:number;
}
export interface SyncPlan extends SyncCounts {
  conflicts:{kind:'connection'|'snippet';name:string;copy:string}[];
  skipped:number;
}
export interface SyncPreview {
  id:string;
  location:string;
  createdAt:string;
  counts:SyncPlan;
  destinationCounts?:SyncCounts;
  theme:'light'|'dark';
  sidebarWidth:number;
  unbound:number;
  items:{name:string;env:string;type:string;host:string;port:number}[];
  titles:string[];
}

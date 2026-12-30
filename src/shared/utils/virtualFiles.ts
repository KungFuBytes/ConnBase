import type {FilesystemDeclaration,FilesystemCapability,VirtualContent,VirtualEntry} from '../../../sdk';

export const fileCapabilities:FilesystemCapability[]=['read','write','mkdir','rename','delete','upload','download'];
export const virtualFileLimit=4*1024*1024;
const rootPattern=/^(?!(?:file|data|javascript|blob|about):)[a-z][a-z0-9+.-]{0,31}:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:[.][a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\/(?:[a-zA-Z0-9_-][a-zA-Z0-9._-]*\/)*$/;
const providerId=/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;
export function visibleText(value:unknown,max:number):value is string{
  return typeof value==='string' && !!value && value.length<=max && value.trim()===value &&
    !/[\p{Cc}\p{Cs}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/u.test(value);
}
export function validFilesystemDeclarations(value:unknown):value is FilesystemDeclaration[]{
  if(!Array.isArray(value) || !value.length || value.length>8)return false;
  const ids=new Set<string>();
  for(const item of value){
    if(!item || typeof item!=='object' || Array.isArray(item) || Object.keys(item).length!==5)return false;
    const {id,label,rootUri,capabilities:caps}=item;
    if(item.scope!=='connection' && item.scope!=='standalone')return false;
    if(!visibleText(id,64) || !providerId.test(id) || ids.has(id) ||
      !visibleText(label,60) || !visibleText(rootUri,512) || !rootPattern.test(rootUri) ||
      !Array.isArray(caps) || caps.length>fileCapabilities.length || !caps.includes('read') || new Set(caps).size!==caps.length ||
      (caps.includes('upload') && !caps.includes('write')) ||
      !caps.every(cap=>fileCapabilities.includes(cap)))return false;
    ids.add(id);
  }
  return true;
}

export function validEntryName(value:unknown):value is string{
  return visibleText(value,255) && value!=='.' && value!=='..' && !/[\\/]/.test(value);
}
export function childUri(parent:string,name:string,directory:boolean){
  if(!validEntryName(name))throw Error('名称无效，请去除斜杠、控制字符或首尾空白。');
  const uri=parent+encodeURIComponent(name)+(directory?'/':'');
  if(uri.length>4096)throw Error('路径过长。');
  return uri;
}

export type FileTransferCommand=
  | {op:'download';name:string;requestId:string}
  | {op:'upload';requestId:string};
export interface FileTransferProgress {
  requestId:string;
  name:string;
  direction:'download'|'upload';
  size:number;
  done:number;
  committing:boolean;
}
export type FileViewCommand=
  | FileTransferCommand
  | {op:'list'|'next'|'up'|'root'}
  | {op:'enter';name:string}
  | {op:'read';name:string}
  | {op:'mkdir';name:string}
  | {op:'write';name:string;dataBase64:string;create:boolean}
  | {op:'rename';name:string;target:string;overwrite:boolean}
  | {op:'delete';name:string;recursive:boolean};
export type FileViewResponse=
  | {type:'downloaded';name:string;size:number}
  | {type:'directory';uri:string;entries:VirtualEntry[];more:boolean}
  | {type:'preview';name:string;content:Omit<VirtualContent,'etag'>}
  | {type:'cancelled'|'changed'};
export type FileViewScope = {providerId:string;requestId:string} & (
  | {connectionId:string;connectedAt:string}
  | {pluginId:string;revision:string}
);
export interface FileViewAccess {
  token:string;
  definition:FilesystemDeclaration;
  readOnly:boolean;
}

import {validate as uuid} from 'uuid';
import {createHash} from 'node:crypto';
import {preferenceKeys,type PreferenceKey,type Selection,type SyncScope} from '../../shared/types/sync';

export class ScopeError extends Error{
  constructor(){super('所选条目已变化或同步范围为空，请重新选择。');}
}

function list(value:Selection){
  return value==='all'||Array.isArray(value)&&value.length<=4096&&
    new Set(value).size===value.length&&value.every(id=>typeof id==='string'&&!!id.trim()&&id.length<=512);
}

function explicit(items:string[],within:Selection){
  if(!Array.isArray(items)||!list(items))return false;
  if(within==='all')return true;
  const allowed=new Set(within);
  return items.every(id=>allowed.has(id));
}

export function validScope(scope:SyncScope){
  return !!scope && Object.keys(scope).length===11 && typeof scope.pins==='boolean' &&
    explicit(scope.serviceSecrets,'all')&&scope.serviceSecrets.length<=97&&
    scope.serviceSecrets.every(id=>/^[dsj]:/.test(id)?uuid(id.slice(2)):/^(?:t:[a-f0-9]{64}|r(?:0|[1-9]\d?))$/.test(id))&&
    list(scope.models)&&explicit(scope.modelSecrets,scope.models)&&explicit(scope.panels,'all')&&
    scope.panels.every(id=>/^[0-9a-f]{64}:[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(id))&&
    list(scope.connections)&&list(scope.profiles)&&list(scope.snippets)&&list(scope.settings)&&
    explicit(scope.connectionSecrets,scope.connections)&&explicit(scope.profileSecrets,scope.profiles)&&
    (scope.settings==='all'||scope.settings.every(k=>preferenceKeys.includes(k))) &&
    !!(scope.serviceSecrets.length||scope.models.length||scope.panels.length||scope.connections.length||scope.profiles.length||scope.snippets.length||scope.settings.length);
}

export function selected<T>(items:T[],ids:Selection,key:(row:T)=>string){
  if(ids==='all')return items;
  const wanted=new Set(ids);
  const result=items.filter(row=>wanted.has(key(row)));
  if(result.length!==wanted.size || new Set(result.map(key)).size!==wanted.size)throw new ScopeError();
  return result;
}

// The scope is local. Only its policy travels, never a device's IDs.
export interface Coverage {
  allModels:boolean;
  allProfiles:boolean;
  allConnections:boolean;
  allSnippets:boolean;
  allSettings:boolean;
  pins:boolean;
}

export function coverage(scope:SyncScope):Coverage{
  return {allModels:scope.models==='all',allProfiles:scope.profiles==='all',allConnections:scope.connections==='all',allSnippets:scope.snippets==='all',
    allSettings:scope.settings==='all',pins:scope.pins};
}

export function validCoverage(c:Coverage){
  return !!c && Object.keys(c).length===6 &&
    [c.allModels,c.allProfiles,c.allConnections,c.allSnippets,c.allSettings,c.pins].every(v=>typeof v==='boolean');
}

export function restoredScope(c:Coverage,connections:string[],snippets:string[],settings:PreferenceKey[],
  profiles:string[],connectionSecrets:string[],profileSecrets:string[],
  models:string[],modelSecrets:string[],panels:string[],serviceSecrets:string[]):SyncScope{
  return {models:c.allModels?'all':models,modelSecrets,panels,serviceSecrets,
    profiles:c.allProfiles?'all':profiles,profileSecrets,connectionSecrets,
    connections:c.allConnections?'all':connections,snippets:c.allSnippets?'all':snippets,
    settings:c.allSettings?'all':settings,pins:c.pins};
}

// A receipt permits another write only for this version AND this exact local selection.
export function approvedVersion(digest:string,scope:SyncScope){
  const sort=(value:Selection)=>value==='all'?value:value.slice().sort();
  return createHash('sha256').update(JSON.stringify([digest,sort(scope.connections),sort(scope.snippets),
    sort(scope.settings),scope.pins,sort(scope.profiles),sort(scope.connectionSecrets),sort(scope.profileSecrets),
    sort(scope.models),sort(scope.modelSecrets),sort(scope.panels),sort(scope.serviceSecrets)])).digest('hex');
}

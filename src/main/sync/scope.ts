import {createHash} from 'node:crypto';
import {preferenceKeys,type PreferenceKey,type Selection,type SyncScope} from '../../shared/types/sync';

export class ScopeError extends Error{
  constructor(){super('所选条目已变化或同步范围为空，请重新选择。');}
}

function list(value:Selection){
  return value==='all'||Array.isArray(value)&&value.length<=4096&&
    new Set(value).size===value.length&&value.every(id=>typeof id==='string'&&!!id.trim()&&id.length<=512);
}

export function validScope(scope:SyncScope){
  return !!scope && Object.keys(scope).length===4 && typeof scope.pins==='boolean' &&
    list(scope.connections)&&list(scope.snippets)&&list(scope.settings)&&
    (scope.settings==='all'||scope.settings.every(k=>preferenceKeys.includes(k))) &&
    !!(scope.connections.length||scope.snippets.length||scope.settings.length);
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
  allConnections:boolean;
  allSnippets:boolean;
  allSettings:boolean;
  pins:boolean;
}

export function coverage(scope:SyncScope):Coverage{
  return {allConnections:scope.connections==='all',allSnippets:scope.snippets==='all',
    allSettings:scope.settings==='all',pins:scope.pins};
}

export function validCoverage(c:Coverage){
  return !!c && Object.keys(c).length===4 &&
    [c.allConnections,c.allSnippets,c.allSettings,c.pins].every(v=>typeof v==='boolean');
}

export function restoredScope(c:Coverage,connections:string[],snippets:string[],settings:PreferenceKey[]):SyncScope{
  return {connections:c.allConnections?'all':connections,snippets:c.allSnippets?'all':snippets,
    settings:c.allSettings?'all':settings,pins:c.pins};
}

// A receipt permits another write only for this version AND this exact local selection.
export function approvedVersion(digest:string,scope:SyncScope){
  const sort=(value:Selection)=>value==='all'?value:value.slice().sort();
  return createHash('sha256').update(JSON.stringify([digest,sort(scope.connections),sort(scope.snippets),
    sort(scope.settings),scope.pins])).digest('hex');
}

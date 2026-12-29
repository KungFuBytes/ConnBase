import type {SqlCatalogRequest,SqlCatalogResult,SqlRoutineList,SqlRoutineResult} from '../../../sdk/adapter';
export type {SqlCatalogItem} from '../../../sdk/adapter';
export type ObjectReference = Omit<Extract<SqlCatalogRequest,{action:'resolve'}>,'action'>;
export type ReferenceRequest = {action:'references';includeSource:boolean} & ObjectReference;
export type ReferenceResult = {kind:'references';object:ObjectReference;source?:string;partial:boolean;
  incoming:ObjectReference[];outgoing:ObjectReference[]};
export type CatalogRequest = {connectionId:string;requestId:string} & (SqlCatalogRequest|SqlRoutineList|ReferenceRequest|{action:'cancel'});
export type CatalogResult = SqlCatalogResult|SqlRoutineResult|ReferenceResult|{kind:'error';message:string}|{kind:'canceled'};

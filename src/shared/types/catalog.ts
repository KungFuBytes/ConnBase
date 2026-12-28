import type {SqlCatalogRequest,SqlCatalogResult} from '../../../sdk/adapter';
export type {SqlCatalogItem} from '../../../sdk/adapter';
export type CatalogRequest = {connectionId:string;requestId:string} & (SqlCatalogRequest|{action:'cancel'});
export type CatalogResult = SqlCatalogResult|{kind:'error';message:string}|{kind:'canceled'};

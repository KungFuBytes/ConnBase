import type {FilesystemDeclaration} from '../../../../sdk';
import {connectorFor,type Plugin} from '../../../shared/plugins/catalog';
import type {ConnectionConfig} from '../../../shared/types/connection';
import type {WorkspaceTab} from '../../../shared/types/workspace';


export function defaultFiles(connection:ConnectionConfig,plugins:Plugin[]){
  const plugin=connectorFor(plugins,connection);
  if(plugin?.available && plugin.profile.kind==='filesystem')return plugin.profile.filesystems?.find(f=>f.scope==='connection');
}

export function fileTab(connection:ConnectionConfig,provider:FilesystemDeclaration):Omit<WorkspaceTab,'id'>{
  return {kind:'virtual-files',title:provider.label+' · '+connection.name,connectionId:connection.id,
    dbType:connection.type,providerId:provider.id};
}

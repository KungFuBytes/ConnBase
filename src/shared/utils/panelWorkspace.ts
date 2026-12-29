import type {WorkspaceService} from '../../../sdk';
import {validEditFields} from './connectionEdits';
import {validPanelAi} from './panelAi';

const entry=(id:unknown)=>typeof id==='string' && /^[a-z][a-z0-9_-]{0,31}$/.test(id);
const dimension=(n:unknown)=>typeof n==='number' && Number.isSafeInteger(n) && n>0 && n<=16384;
function validContext(value:unknown){
  return typeof value==='string' && value.length<=4096 && !/[\ud800-\udfff]/u.test(value) &&
    new TextEncoder().encode(value).length<=4096;
}
function validTitle(value:unknown){
  return value===null || (typeof value==='string' && value.trim()===value && value.length>0 &&
    value.length<=48 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(value));
}

// Validate both sides of the IPC boundary. Never forward arbitrary options to an OS window.
export function workspaceService(input:unknown):WorkspaceService|undefined{
  if(!input || typeof input!=='object' || Array.isArray(input))return;
  const data=input as Record<string,unknown>;
  const {op,viewId,width,height}=data;
  const only=(...keys:string[])=>Object.keys(input).every(k=>k==='op' || keys.includes(k));
  const context=!Object.hasOwn(data,'context') || (entry(viewId) && validContext(data.context));
  switch(op){
    case 'getTitle': case 'close': if(only())return 'workspace:tabs';break;
    case 'setTitle': if(only('title') && validTitle(data.title))return 'workspace:tabs';break;
    case 'openPanel':
      if(only('viewId','context') && (viewId===null || entry(viewId)) && context)return 'workspace:tabs';
      break;
    case 'openWorkbench': if(only('viewId') && entry(viewId))return 'workspace:tabs';break;
    case 'openFiles': if(only())return 'workspace:files';break;
    case 'setRecommendations':case 'clearRecommendations':case 'openConversation':
      if(validPanelAi(input))return 'ai:conversation';
      break;
    case 'getEditFields': if(only())return 'connections:edit';break;
    case 'openEdit':
      if(only('ticket','fields') && typeof data.ticket==='string' &&
         /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(data.ticket) &&
         (!Object.hasOwn(data,'fields') || validEditFields(data.fields)))return 'connections:edit';
      break;
    case 'openFloating':
      if(only('viewId','width','height','context') && entry(viewId) && context &&
        dimension(width) && dimension(height))return 'workspace:floating';
      break;
    case 'closeFloating':
      if(only('viewId') && (!Object.hasOwn(data,'viewId') || entry(viewId)))return 'workspace:floating';
      break;
    case 'beginDrag': if(only())return 'workspace:floating';break;
    case 'endDrag':
      if(only('snap') && (!Object.hasOwn(data,'snap') || typeof data.snap==='boolean'))return 'workspace:floating';
      break;
    case 'setSize':
      if(only('width','height') && dimension(width) && dimension(height))return 'workspace:floating';
  }
}

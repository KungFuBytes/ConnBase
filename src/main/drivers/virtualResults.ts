import type {VirtualContent,VirtualEntry,VirtualMutation} from '../../../sdk';
import {childUri,virtualFileLimit,visibleText,validEntryName} from '../../shared/utils/virtualFiles';

export const pageSize=100;
export function requireFile(ok:unknown,message='文件服务返回了无效数据。'):asserts ok{
  if(!ok)throw Error(message);
}
export function shape(value:unknown,keys:string){
  return !!value && typeof value==='object' && !Array.isArray(value) &&
    Object.keys(value).every(k=>keys.split(' ').includes(k));
}
const mime=(type?:string)=>type===undefined || visibleText(type,127) && /^[a-zA-Z0-9][a-zA-Z0-9.+_-]*\/[a-zA-Z0-9][a-zA-Z0-9.+_-]*$/.test(type);

export function checkBytes(data:string){
  requireFile(typeof data==='string' && data.length<=Math.ceil(virtualFileLimit/3)*4 && data.length%4===0);
  const bytes=Buffer.from(data,'base64');
  requireFile(bytes.length<=virtualFileLimit && bytes.toString('base64')===data);
  return bytes.length;
}

export function checkContent(content:VirtualContent){
  requireFile(shape(content,'dataBase64 contentType truncated etag') &&
    typeof content.truncated==='boolean' && mime(content.contentType) &&
    (content.etag===undefined || visibleText(content.etag,1024)));
  checkBytes(content.dataBase64);
  const {dataBase64,truncated,contentType}=content;
  return {dataBase64,truncated,...(contentType?{contentType}:{})};
}

function validEntry(parent:string,entry:VirtualEntry){
  return shape(entry,'name uri kind size modifiedAt contentType') && validEntryName(entry.name) &&
    ['directory','file','symlink','other'].includes(entry.kind) &&
    entry.uri===childUri(parent,entry.name,entry.kind==='directory') && mime(entry.contentType) &&
    (entry.size===undefined || (Number.isSafeInteger(entry.size) && entry.size>=0)) &&
    (entry.modifiedAt===undefined || (visibleText(entry.modifiedAt,36) &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(entry.modifiedAt) &&
      Number.isFinite(Date.parse(entry.modifiedAt))));
}

export function checkPage(parent:string,page:{entries:VirtualEntry[];nextCursor?:string}){
  requireFile(shape(page,'entries nextCursor') && Array.isArray(page.entries) && page.entries.length<=pageSize &&
    (page.nextCursor===undefined || (page.entries.length && visibleText(page.nextCursor,1024))));
  for(const entry of page.entries)requireFile(validEntry(parent,entry));
}

export function checkMutation(parent:string,target:string,response:VirtualMutation){
  requireFile(shape(response,'success message entry') && typeof response.success==='boolean' &&
    (response.message===undefined || visibleText(response.message,1024)) &&
    (response.entry===undefined || (validEntry(parent,response.entry) && response.entry.uri===target)));
  requireFile(response.success,'操作未完成。文件可能已变化，请刷新目录后核对。');
}

import type {PanelClipboardCommand} from '../../../sdk';

const textLimit=256*1024;
export function validClipboardText(value:unknown):value is string {
  return typeof value==='string' && value.length>0 && value.length<=textLimit && !value.includes('\0') &&
    new TextEncoder().encode(value).length<=textLimit;
}

export function isClipboardCommand(data:unknown):data is PanelClipboardCommand {
  if(!data || typeof data!=='object' || Array.isArray(data) || !Object.hasOwn(data,'op'))return false;
  const value=data as Record<string,unknown>;
  const keys=Object.keys(value).length;
  if(value.op==='readText')return keys===1;
  if(keys!==2)return false;
  if(value.op==='writeText')return Object.hasOwn(value,'text') && validClipboardText(value.text);
  return value.op==='writePng' && Object.hasOwn(value,'png') && value.png instanceof Uint8Array &&
    value.png.byteLength>0 && value.png.byteLength<=2*1024*1024;
}

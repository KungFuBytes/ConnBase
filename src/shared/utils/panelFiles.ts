import type {PanelFileCommand} from '../../../sdk';

export const fileChunkBytes=256*1024;
const integer=(n:unknown):n is number=>Number.isSafeInteger(n) && (n as number)>=0;
export function safeFileName(name:unknown):name is string{
  return typeof name==='string' && name.length>0 && name.length<=180 && name.trim()===name &&
    !/[\\/:*?"<>|\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(name) &&
    !name.startsWith('.') && !name.endsWith('.') &&
    !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(name);
}
export function isFileCommand(raw:unknown):raw is PanelFileCommand{
  if(!raw || typeof raw!=='object' || Array.isArray(raw) || !Object.hasOwn(raw,'op'))return false;
  const cmd=raw as Record<string,unknown>,keys=Object.keys(cmd);
  if(cmd.op==='pick')return keys.length===2 && keys.includes('multiple') && typeof cmd.multiple==='boolean';
  if(cmd.op==='beginSave')return keys.includes('name') && keys.every(k=>['op','name','size','contentType'].includes(k)) &&
    safeFileName(cmd.name) && (!keys.includes('size') || integer(cmd.size)) &&
    (!keys.includes('contentType') || (typeof cmd.contentType==='string' && /^[a-z0-9.+-]{1,40}\/[a-z0-9.+-]{1,80}$/i.test(cmd.contentType)));
  if(!keys.includes('handle') || typeof cmd.handle!=='string' || !/^[a-f0-9-]{36}$/.test(cmd.handle))return false;
  if(cmd.op==='cancel' || cmd.op==='finish')return keys.length===2;
  if(!keys.includes('offset') || !integer(cmd.offset))return false;
  if(cmd.op==='read')return keys.length===3 || (keys.length===4 && keys.includes('length') &&
    integer(cmd.length) && cmd.length>0 && cmd.length<=fileChunkBytes);
  return cmd.op==='write' && keys.length===4 && keys.includes('bytes') &&
    cmd.bytes instanceof Uint8Array && cmd.bytes.byteLength>0 && cmd.bytes.byteLength<=fileChunkBytes;
}

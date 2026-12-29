import {unzipSync,zipSync} from 'fflate';
import {maxBytes} from './envelope';

export class SyncRefusal extends Error{
  constructor(readonly reason:'credentials'|'remote',message:string){super(message);}
}

const zipEntry='workspace.cbsync';
export const archiveLimit=maxBytes+256;
const invalid='快照文件格式无效或超过大小限制。';
export const archive=(raw:Buffer)=>Buffer.from(zipSync({[zipEntry]:raw},{level:0,mtime:new Date(2000,0,1)}));

export function unpack(data:Buffer,zip:boolean){
  if(zip){
    try{
      // Accept only our single stored (already encrypted) member. No extraction to disk.
      let count=0;
      const files=unzipSync(data,{filter:f=>{
        if(++count!==1||f.name!==zipEntry||f.compression!==0||!f.size||f.size>maxBytes||f.originalSize!==f.size)throw Error();
        return true;
      }});
      const bytes=Buffer.from(files[zipEntry]);
      if(count!==1||!archive(bytes).equals(data))throw Error();
      data=bytes;
    }catch{throw new SyncRefusal('remote','仅支持当前 ConnBase 导出的单文件加密快照 ZIP。');}
  }
  if(!data.length||data.length>maxBytes||!Buffer.from(data.toString()).equals(data))throw new SyncRefusal('remote',invalid);
  return data.toString();
}

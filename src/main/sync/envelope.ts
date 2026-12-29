import {randomBytes} from 'node:crypto';
import {passwordKey,seal,unseal} from '../security/cryptoStore';
import {checkSnapshot,type Snapshot} from './snapshot';

const format='ConnBase Sync';
const version=2;
const context='ConnBase Sync v2';
export const maxBytes=12*1024*1024;

export async function encodeSnapshot(data:Snapshot,password:string){
  checkSnapshot(data);
  const body=Buffer.from(JSON.stringify(data));
  if(body.length>8*1024*1024)throw Error('工作台快照超过 8 MiB，请减少收藏的 SQL。');
  const salt=randomBytes(16).toString('base64');
  const key=await passwordKey(password,salt,'同步口令');
  try{
    return JSON.stringify({format,version,salt,payload:seal(key,body,context)});
  }finally{key.fill(0);body.fill(0);}
}

export async function decodeSnapshot(raw:string,password:string):Promise<Snapshot>{
  try{
    if(typeof raw!=='string'||Buffer.byteLength(raw)>maxBytes)throw Error();
    const {format:name,version:v,salt,payload,...rest}=JSON.parse(raw);
    if(name!==format||v!==version||Object.keys(rest).length||typeof salt!=='string'||salt.length!==24||
      typeof payload!=='string'||!payload)throw Error();
    const key=await passwordKey(password,salt,'同步口令');
    try{
      const body=unseal(key,payload,context);
      try{
        if(body.length>8*1024*1024)throw Error();
        const data:Snapshot=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(body));
        checkSnapshot(data);
        return data;
      }finally{body.fill(0);}
    }finally{key.fill(0);}
  }catch{throw Error('无法读取快照。请核对同步口令、文件完整性和格式版本。');}
}

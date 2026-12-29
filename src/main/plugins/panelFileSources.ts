import {promises as fs,type BigIntStats} from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {matchesOpenFile} from '../io/fileOutput';
import type {PanelFile} from '../../../sdk';

export class FileRequestError extends Error {}
export interface PanelSource {
  path:string;
  version:string;
  info:PanelFile;
}

const mimeTypes=new Map(Object.entries({
  csv:'text/csv',tsv:'text/tab-separated-values',txt:'text/plain',log:'text/plain',md:'text/markdown',
  sql:'application/sql',json:'application/json',xml:'application/xml',zip:'application/zip',
  png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',pdf:'application/pdf'
}));

function version(stat:BigIntStats){
  if(!stat.isFile() || stat.nlink!==1n || stat.size>BigInt(Number.MAX_SAFE_INTEGER))
    throw new FileRequestError('只能读取普通文件，请排除链接、目录和超大文件');
  return [stat.dev,stat.ino,stat.size,stat.birthtimeNs,stat.mtimeNs,stat.ctimeNs].join('/');
}

// Collect metadata only. File descriptors are opened on demand, never one per dropped item.
export async function collectSources(paths:string[],drop:boolean,check:()=>void){
  const files:PanelSource[]=[];
  let truncated=false,visited=0;
  const cap=drop?2000:4096;
  async function visit(input:string,relativePath:string,depth:number):Promise<void>{
    check();
    if(files.length>=cap || ++visited>16000){truncated=true;return;}
    const stat=await fs.lstat(input,{bigint:true});
    if(drop && (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())))return;
    const real=await fs.realpath(input);
    if(depth>0 && real!==path.resolve(input))throw new FileRequestError('文件夹内容已变化，请重新拖入');
    if(drop && stat.isDirectory()){
      if(depth>=8){truncated=true;return;}
      const entries=await fs.opendir(real);
      for await(const item of entries){
        if(files.length>=cap || visited>=16000){truncated=true;break;}
        if(item.name.startsWith('.') || item.isSymbolicLink()){
          if(++visited%64===0)check();
          continue;
        }
        await visit(path.join(real,item.name),relativePath+'/'+item.name,depth+1);
      }
      return;
    }
    const name=path.basename(input);
    const contentType=mimeTypes.get(path.extname(name).slice(1).toLowerCase())??'application/octet-stream';
    files.push({path:real,version:version(stat),info:{handle:randomUUID(),name,size:Number(stat.size),contentType,
      ...(drop && {relativePath})}});
  }
  for(const input of paths){
    if(files.length>=cap || visited>=16000){truncated=true;break;}
    const name=path.basename(input);
    if(!path.isAbsolute(input) || !name)throw new FileRequestError('请选择具体的文件或文件夹');
    if(drop && name.startsWith('.'))continue;
    await visit(input,name,0);
  }
  check();
  return {files,truncated};
}

export async function readChunk(source:PanelSource,offset:number,length:number,check:()=>void){
  if(offset>source.info.size)throw new FileRequestError('读取位置超出文件大小');
  const changed='源文件已变化，请重新选择';
  const pathInfo=await fs.lstat(source.path,{bigint:true});
  if(version(pathInfo)!==source.version)throw new FileRequestError(changed);
  check();
  const file=await fs.open(source.path,'r');
  try{
    const opened=await file.stat({bigint:true});
    if(!matchesOpenFile(pathInfo,opened) || pathInfo.mtimeNs!==opened.mtimeNs ||
      pathInfo.ctimeNs!==opened.ctimeNs)throw new FileRequestError(changed);
    const bytes=new Uint8Array(Math.min(length,source.info.size-offset));
    let filled=0;
    while(filled<bytes.length){
      check();
      const {bytesRead}=await file.read(bytes,filled,bytes.length-filled,offset+filled);
      if(!bytesRead)throw new FileRequestError(changed);
      filled+=bytesRead;
    }
    if(version(await file.stat({bigint:true}))!==version(opened) ||
        version(await fs.lstat(source.path,{bigint:true}))!==source.version)throw new FileRequestError(changed);
    return {bytes,eof:offset+filled===source.info.size};
  }finally{await file.close();}
}

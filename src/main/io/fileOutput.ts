import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// Windows Electron can return dev=0 for path lookups and a volume id for the open handle.
// Keep full version checks between like calls. Across the two APIs compare the file id,
// creation time and size in the already resolved directory.
export function matchesOpenFile(pathInfo:fs.BigIntStats,opened:fs.BigIntStats){
  return pathInfo.isFile() && opened.isFile() && pathInfo.nlink===1n && opened.nlink===1n &&
    (pathInfo.dev===opened.dev || (process.platform==='win32' && pathInfo.dev===0n)) && pathInfo.ino===opened.ino &&
    pathInfo.birthtimeNs===opened.birthtimeNs && pathInfo.size===opened.size;
}

async function destinationVersion(filePath:string) {
  try {
    const file=await fs.promises.lstat(filePath,{bigint:true});
    if (!file.isFile() || file.nlink!==1n) throw Error('请选择普通文件，不能替换链接或目录。');
    return [file.dev,file.ino,file.size,file.mtimeNs,file.ctimeNs].join('/');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code==='ENOENT') return null;
    throw error;
  }
}

// Only publish a complete, flushed sibling of the selected file. The caller owns the final grant check.
export async function beginFileOutput(filePath:string){
  const version=await destinationVersion(filePath);
  const directory=await fs.promises.realpath(path.dirname(filePath));
  const temp=path.join(directory,`.connbase-${randomUUID()}.tmp`);
  const file=await fs.promises.open(temp,'wx',0o600);
  let published=false;
  return {
    file,
    async finish(check:()=>void){
      await file.sync();
      const opened=await file.stat({bigint:true});
      await file.close();
      const current=await fs.promises.lstat(temp,{bigint:true});
      if(!matchesOpenFile(current,opened) || await fs.promises.realpath(path.dirname(filePath))!==directory ||
        await destinationVersion(filePath)!==version)throw Error('导出期间目标文件已变化，未替换原文件。');
      check();
      await fs.promises.rename(temp,filePath);
      published=true;
    },
    async discard(){
      if(published)return;
      try{await file.close();}
      finally{await fs.promises.rm(temp,{force:true});}
    }
  };
}

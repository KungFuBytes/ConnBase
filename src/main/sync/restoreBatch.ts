import fs from 'node:fs';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import type {CryptoStore} from '../security/cryptoStore';

/** A prepared change contains only OS-encrypted file contents. No store publishes its cache before commit. */
export interface PreparedChange {
  file:string;
  before:string|null;
  after:string;
  committed:()=>void;
}
interface Undo {file:string;before:string|null;written:string}
interface RestoreLog {version:1;previous:string;next:string;files:Undo[]}
const workspace='nexusdb-store.json';
const journal='nexusdb-sync-pending.json';
const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
const hash=(s:unknown)=>typeof s==='string'&&/^[0-9a-f]{64}$/.test(s);
const invalid='恢复记录或本机配置已变化，请备份工作台目录并检查，原文件已保留。';

function destination(dir:string,file:string,create=false){
  if(file==='nexusdb-agent.json')return join(dir,file);
  if(!/^panel-state\/[a-f0-9]{64}\.json$/.test(file))throw Error(invalid);
  const parent=join(dir,'panel-state');
  if(create)fs.mkdirSync(parent,{mode:0o700,recursive:true});
  const stat=fs.lstatSync(parent,{throwIfNoEntry:false});
  if(stat&&!stat.isDirectory())throw Error(invalid);
  return join(dir,file);
}

export function currentFile(path:string){
  const stat=fs.lstatSync(path,{throwIfNoEntry:false});
  if(!stat)return null;
  if(!stat.isFile()||!stat.size)throw Error(invalid);
  return fs.readFileSync(path,'utf8');
}

function replace(path:string,body:string){
  const temp=path+'.'+randomUUID()+'.tmp';
  try{
    fs.writeFileSync(temp,body,{encoding:'utf8',mode:0o600,flag:'wx',flush:true});
    fs.renameSync(temp,path);
  }finally{fs.rmSync(temp,{force:true});}
}

// The workspace is renamed last. Its encrypted digest distinguishes an interrupted restore
// from a committed one whose undo log wasn't removed before the application closed.
export function recoverRestore(dir:string,vault:CryptoStore){
  const path=join(dir,journal),sealed=currentFile(path);
  if(sealed===null)return;
  try{
    const log:RestoreLog=JSON.parse(vault.openWorkspace(sealed));
    if(!log||log.version!==1||Object.keys(log).length!==4||!hash(log.previous)||!hash(log.next)||
      log.previous===log.next||!Array.isArray(log.files)||!log.files.length||log.files.length>4097||
      new Set(log.files.map(c=>c.file)).size!==log.files.length)throw Error();
    const file=currentFile(join(dir,workspace));
    if(!file)throw Error();
    const head=digest(file),undo=head===log.previous;
    if(!undo&&head!==log.next)throw Error();
    const pending:Undo[]=[];
    for(const row of log.files){
      if(!row||typeof row.file!=='string'||Object.keys(row).length!==3||!hash(row.written)||
        (row.before!==null&&(typeof row.before!=='string'||!row.before)))throw Error();
      const current=currentFile(destination(dir,row.file));
      if(undo&&current===row.before)continue;
      if(!current||digest(current)!==row.written)throw Error();
      if(undo)pending.push(row);
    }
    for(const row of pending.reverse()){
      const target=destination(dir,row.file);
      if(row.before===null)fs.unlinkSync(target);
      else replace(target,row.before);
    }
    fs.unlinkSync(path);
  }catch{throw Error(invalid);}
}

export function commitRestore(dir:string,vault:CryptoStore,previous:string,next:string,changes:PreparedChange[]){
  const path=join(dir,journal),main=join(dir,workspace);
  if(currentFile(path)!==null||currentFile(main)!==previous||
    changes.some(c=>currentFile(destination(dir,c.file))!==c.before))throw Error(invalid);
  if(!changes.length){replace(main,next);return;}
  if(new Set(changes.map(c=>c.file)).size!==changes.length)throw Error(invalid);
  const log:RestoreLog={version:1,previous:digest(previous),next:digest(next),
    files:changes.map(c=>({file:c.file,before:c.before,written:digest(c.after)}))};
  replace(path,vault.sealWorkspace(JSON.stringify(log)));
  try{
    for(const c of changes)replace(destination(dir,c.file,true),c.after);
    replace(main,next);
  }catch{
    recoverRestore(dir,vault);
    throw Error('恢复写入失败，已还原本次涉及的文件。请检查磁盘与权限。');
  }
  for(const change of changes)change.committed();
  try{fs.unlinkSync(path);}catch{/* A committed log is checked again on next startup. */}
}

import {it,expect,vi} from 'vitest';
import type {FilesystemDeclaration,VirtualEntry} from '../sdk';
import type {FilesystemProvider} from '../sdk/driver';
import {VirtualBrowser,verifyProviders} from '../src/main/drivers/virtualBrowser';
import {virtualFileLimit as max,childUri} from '../src/shared/utils/virtualFiles';

const root='vault://work/team/',definition:FilesystemDeclaration={
  scope:'connection',id:'demo.files',label:'项目',rootUri:root,capabilities:['read','mkdir','write','rename','delete']};
const identity={providerId:definition.id,connectionId:'team'};
const entry=(name:string,directory=false,base=root):VirtualEntry=>({
  name,uri:childUri(base,name,directory),kind:directory?'directory':'file'
});
const file=entry('今日 #1.txt'),folder=entry('notes',true),other=entry('sample.png');
const preview={truncated:false,dataBase64:'aGk=',contentType:'text/plain',etag:'server-side-version'};
function setup(readOnly=false){
  const list=vi.fn<FilesystemProvider['list']>(async({cursor})=>cursor?{entries:[other]}:{entries:[file,folder],nextCursor:'token-1'});
  const read=vi.fn<FilesystemProvider['read']>(async()=>preview);
  const write=vi.fn<NonNullable<FilesystemProvider['write']>>(async()=>({success:true}));
  const mkdir=vi.fn<NonNullable<FilesystemProvider['createDirectory']>>(async()=>({success:true}));
  const rename=vi.fn<NonNullable<FilesystemProvider['rename']>>(async()=>({success:true}));
  const remove=vi.fn<NonNullable<FilesystemProvider['delete']>>(async()=>({success:true}));
  const provider={list,read,write,rename,delete:remove,createDirectory:mkdir};
  const confirm=vi.fn(async(_detail:string)=>true);
  const check=vi.fn(()=>{});
  const browser=new VirtualBrowser(identity.connectionId,definition,provider,readOnly,check,confirm);
  return {list,read,write,rename,remove,mkdir,provider,confirm,check,browser,send:browser.command.bind(browser)};
}
const listing={op:'list'} as const,readFile={op:'read',name:file.name} as const;
const save={op:'write',name:file.name,dataBase64:'YWJj',create:false} as const;

it('requires exact signed methods and provider ids even when the connector has other capabilities',()=>{
  const {provider}=setup();
  const correct={[definition.id]:provider};
  expect(()=>verifyProviders([definition],correct)).not.toThrow();
  expect(()=>verifyProviders(undefined,undefined)).not.toThrow();
  for(const bad of [undefined,{},{x:provider},{...correct,x:provider},{[definition.id]:{...provider,read:1}},
    {[definition.id]:{...provider,createDirectory:undefined}}])expect(()=>verifyProviders([definition],bad as never)).toThrow();
  expect(()=>verifyProviders(undefined,correct)).toThrow();
  expect(()=>verifyProviders([{...definition,capabilities:['read']}],correct)).toThrow();
});
it('paginates with private cursors, uses connection and provider identity and only walks listed children',async()=>{
  const {send,list,read}=setup();
  await expect(send(readFile)).rejects.toThrow();
  const page=await send(listing);
  expect(page).toEqual({type:'directory',uri:root,entries:[file,folder],more:true});
  expect(list).toHaveBeenCalledWith({...identity,uri:root,limit:100},expect.any(AbortSignal));
  for(const name of [other.name,'../other','file://anything','a/b','a\\b','.','..','no\n','\u202ex',folder.name])
    await expect(send({op:'read',name})).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
  expect(await send({op:'next'})).toEqual({type:'directory',uri:root,entries:[other],more:false});
  expect(list.mock.calls[1][0].cursor).toBe('token-1');
  await expect(send({op:'next'})).rejects.toThrow();
  list.mockResolvedValueOnce({entries:[entry('child',false,folder.uri)]});
  expect(await send({op:'enter',name:folder.name})).toMatchObject({uri:folder.uri});
  await expect(send(readFile)).rejects.toThrow();
  expect(await send({op:'up'})).toMatchObject({uri:root});
  await expect(send({op:'up'})).rejects.toThrow();
});
it('rejects duplicate names, reused cursors and malformed directory pages without adding invalid entries',async()=>{
  const {send,list}=setup();
  await send(listing);
  for(const page of [
    {entries:[],nextCursor:'bad'}, {entries:[other],nextCursor:'token-1'}, {entries:[file]}, {entries:[other,other]},
    {entries:[other],nextCursor:'\n'},{entries:[other],nextCursor:'x'.repeat(1025)},{entries:['bad']},
    {entries:[other],private:'redact'}, {entries:Array.from({length:101},(_,i)=>entry('file'+i))},
    ...[{name:'..'},{name:'\\x'},{uri:'vault://other/sample.png'},{uri:root+'%73ample.png'},{uri:folder.uri+other.name},
      {credential:'X'},{kind:'disk'},{size:-1},{size:NaN},{modifiedAt:'yesterday'},{contentType:'text/plain\n'}]
      .map(extra=>({entries:[{...other,...extra}]}))]){
    list.mockResolvedValueOnce(page as never);
    await expect(send({op:'next'})).rejects.toThrow();
    await expect(send({op:'read',name:other.name})).rejects.toThrow();
    await send(listing);
  }
});
it('validates bytes and metadata, never returns private ETags or trusts the caller to supply one',async()=>{
  const {send,read,write}=setup();
  await send(listing);
  for(const bad of [{dataBase64:'x'},{dataBase64:'AB=='},{dataBase64:'Q Q=='},{dataBase64:Buffer.alloc(max+1).toString('base64')},
    {truncated:0},{contentType:'text/html;charset=utf-8'},{etag:'\n'},{path:'unsafe'}]){
    read.mockResolvedValueOnce({...preview,...bad} as never);
    await expect(send(readFile)).rejects.toThrow();
  }
  await expect(send(save)).rejects.toThrow();
  expect(await send(readFile)).toEqual({type:'preview',name:file.name,content:{
    truncated:false,dataBase64:'aGk=',contentType:'text/plain'}});
  expect(read.mock.lastCall![0]).toEqual({...identity,uri:file.uri,maxBytes:max});
  await expect(send({...save,etag:'other'} as never)).rejects.toThrow();
  await expect(send({...save,dataBase64:'x'})).rejects.toThrow();
  expect(await send(save)).toEqual({type:'changed'});
  expect(write.mock.lastCall![0]).toEqual({...identity,uri:file.uri,create:false,overwrite:true,dataBase64:'YWJj',etag:preview.etag});
  await expect(send(save)).rejects.toThrow();
});
it('confirms mutations separately, blocks truncated overwrites and guards names, recursion and conflicts',async()=>{
  const {send,confirm,read,write,mkdir,rename,remove}=setup();
  await send(listing);
  read.mockResolvedValueOnce({...preview,truncated:true});
  await send(readFile);
  await expect(send(save)).rejects.toThrow();
  await expect(send({...save,create:true})).rejects.toThrow();
  const create={...save,name:'a #✓',create:true};
  confirm.mockResolvedValueOnce(false);
  expect(await send(create)).toEqual({type:'cancelled'});
  expect(write).not.toHaveBeenCalled();
  await send(create);
  expect(write.mock.calls[0][0]).toEqual({...identity,uri:root+'a%20%23%E2%9C%93',dataBase64:'YWJj',create:true,overwrite:false});
  await send(listing);
  await expect(send({op:'mkdir',name:'..'})).rejects.toThrow();
  await send({op:'mkdir',name:'new'});
  expect(mkdir.mock.calls[0][0]).toEqual({...identity,uri:root+'new/'});
  await send(listing);
  const renameFile={op:'rename' as const,name:file.name,target:other.name,overwrite:true};
  await expect(send(renameFile)).rejects.toThrow();
  await send({op:'next'});
  await expect(send({...renameFile,overwrite:false})).rejects.toThrow();
  await send(renameFile);
  expect(rename.mock.calls[0][0]).toEqual({...identity,sourceUri:file.uri,targetUri:other.uri,overwrite:true});
  await send(listing);
  await expect(send({op:'delete',name:file.name,recursive:true})).rejects.toThrow();
  await send({op:'delete',name:folder.name,recursive:true});
  expect(remove.mock.calls[0][0]).toEqual({...identity,uri:folder.uri,recursive:true});
  expect(confirm.mock.lastCall![0]).toMatch(/递归/);
});
it('rejects every modification on read-only connections or a read-only declaration before consent',async()=>{
  for(const locked of [true,false]){
    const {send,confirm}=setup(locked);
    const s=setup();
    const b=new VirtualBrowser('team',{...definition,capabilities:['read']},s.provider,false,s.check,confirm);
    const execute=locked?send:b.command.bind(b);
    await execute(listing);await execute(readFile);
    for(const command of [save,{op:'mkdir',name:'new'},{op:'delete',name:file.name,recursive:false},
      {op:'rename',name:file.name,target:'new',overwrite:false}] as const)await expect(execute(command)).rejects.toThrow();
    expect(confirm).not.toHaveBeenCalled();
  }
});
it('does not expose raw provider failures or retain a write permission after conflict',async()=>{
  const {send,write,list}=setup();
  list.mockRejectedValueOnce(Error('secret-backend'));
  await expect(send(listing)).rejects.toThrow(/^(?!.*secret-backend)/);
  await send(listing);await send(readFile);
  write.mockResolvedValueOnce({success:false,message:'secret-backend'});
  await expect(send(save)).rejects.toThrow(/^(?!.*secret-backend)/);
  await expect(send(save)).rejects.toThrow();
  expect(write).toHaveBeenCalledTimes(1);
});
it('cancels an unresponsive backend at the per-operation deadline and ignores late results',async()=>{
  vi.useFakeTimers();
  try{
    const {send,list}=setup();
    list.mockImplementationOnce(()=>new Promise(()=>{}));
    const pending=expect(send(listing)).rejects.toThrow('超时');
    const signal=list.mock.calls[0][1];
    await vi.advanceTimersByTimeAsync(30_000);
    await pending;
    expect(signal.aborted).toBe(true);
    await expect(send(readFile)).rejects.toThrow();
    expect(await send(listing)).toMatchObject({type:'directory'});
  }finally{vi.useRealTimers();}
});

it('treats links as display-only and never takes hierarchy or file metadata from the renderer',async()=>{
  const {send,list,read,remove,rename}=setup();
  list.mockResolvedValueOnce({entries:[{...file,kind:'symlink'}]});
  await send(listing);
  await expect(send(readFile)).rejects.toThrow();
  await expect(send({op:'enter',name:file.name})).rejects.toThrow();
  await expect(send({op:'delete',name:file.name,recursive:false})).rejects.toThrow();
  await expect(send({op:'rename',name:file.name,target:'new',overwrite:false})).rejects.toThrow();
  expect([read,remove,rename].every(fn=>!fn.mock.calls.length)).toBe(true);
});

it('rechecks after consent and aborts delayed reads without accepting stale entries',async()=>{
  const {send,check,write,confirm,browser,read}=setup();
  await send(listing);await send(readFile);
  confirm.mockImplementationOnce(async()=>{check.mockImplementationOnce(()=>{throw Error('expired')});return true;});
  await expect(send(save)).rejects.toThrow();
  expect(write).not.toHaveBeenCalled();
  await send(listing);
  let finish!:(value:typeof preview)=>void;
  read.mockImplementationOnce(()=>new Promise(r=>{finish=r;}));
  const pending=send(readFile);
  await expect(send(listing)).rejects.toThrow();
  const signal=read.mock.lastCall![1];
  browser.close();
  await expect(pending).rejects.toThrow();
  expect(signal.aborted).toBe(true);
  finish(preview);
  await expect(send(listing)).rejects.toThrow();
});

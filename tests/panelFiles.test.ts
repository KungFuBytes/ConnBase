import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {BrowserWindow} from 'electron';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {ExtensionGrants} from '../src/main/plugins/extensionGrants';
import {PanelFiles} from '../src/main/plugins/panelFiles';
import {matchesOpenFile} from '../src/main/io/fileOutput';
import {parsePublishManifest} from '../src/main/tools/localTools';
import {code,extensionBase,runtimes} from './fixtures/toolPackage';

const native=vi.hoisted(()=>({showOpenDialog:vi.fn(),showMessageBox:vi.fn(),showSaveDialog:vi.fn()}));
vi.mock('electron',()=>({dialog:native}));
const owner={} as BrowserWindow;
const pick={op:'pick',multiple:true};
const save={op:'beginSave',name:'out.txt',size:3};
const services=['files:read','files:write'];
const parse=(permissions=['ui:panel',...services])=>parsePublishManifest({
  ...extensionBase,kind:'tool',permissions,
  extension:{runtime:{...runtimes.quickjs,services},ui:true,ai:false}
},code,Buffer.from('<p>Test</p>'),'a'.repeat(64));

let root:string,src:string,out:string;
const panels:PanelFiles[]=[];
beforeEach(()=>{
  vi.resetAllMocks();
  root=fs.mkdtempSync(path.join(os.tmpdir(),'cb-host-files-'));
  src=path.join(root,'source.csv');
  out=path.join(root,'dest.txt');
  fs.writeFileSync(src,'abcdef');
  fs.writeFileSync(out,'original');
  native.showOpenDialog.mockResolvedValue({canceled:false,filePaths:[src]});
  native.showMessageBox.mockResolvedValue({response:1});
  native.showSaveDialog.mockResolvedValue({canceled:false,filePath:out});
});
afterEach(async()=>{
  vi.restoreAllMocks();
  await Promise.all(panels.splice(0).map(panel=>panel.close()));
  fs.rmSync(root,{force:true,recursive:true});
});

function fixture(){
  const tool=parse();
  const grants=new ExtensionGrants(root);
  let visible=true;
  const open=()=>{
    const panel=new PanelFiles(owner,tool,grants,()=>visible);
    panels.push(panel);
    return panel;
  };
  const panel=open();
  const access=(read=true,write=true)=>{
    grants.grant(tool,'files:read',read);
    grants.grant(tool,'files:write',write);
  };
  const run=(req:unknown)=>panel.request(req);
  return {open,panel,access,run,hide(){visible=false;}};
}
function value<T>(result:{value?:T;error?:string}){
  if(result.error)throw Error(result.error);
  return result.value as T;
}
const selected=async(panel:PanelFiles)=>{
  const result=value(await panel.request(pick));
  if(!result || !('files' in result))throw Error('no selection');
  return result.files;
};
const target=async(panel:PanelFiles)=>{
  const result=value(await panel.request(save));
  if(!result || !('handle' in result))throw Error('no target');
  return result.handle;
};
const read=(handle:string,offset=0,length=3)=>({op:'read',handle,offset,length});
const write=(handle:string,text='xyz',offset=0)=>({op:'write',handle,bytes:Buffer.from(text),offset});
const finish=(handle:string)=>({op:'finish',handle});
const cancel=(handle:string)=>({op:'cancel',handle});
const temps=()=>fs.readdirSync(root).filter(f=>f.endsWith('.tmp'));

it('requires matching services and separate grants, declines forged paths and preserves cancelled choices',async()=>{
  expect(()=>parse(['ui:panel','files:read'])).toThrow();
  expect(()=>parse(['ui:panel',...services.slice().reverse()])).toThrow();
  const {run,panel,access,hide}=fixture();
  for(const request of [pick,save])expect(await run(request)).toHaveProperty('error');
  expect(await panel.drop([src])).toHaveProperty('error');
  access(true,false);
  expect(await run(save)).toHaveProperty('error');
  for(const invalid of [{...pick,path:src},{op:'pick',multiple:1},{op:'drop',paths:[src]},
      {op:'read',path:src,offset:0},{...save,name:'../secret'},null,{},[]]){
    expect(await run(invalid)).toHaveProperty('error');
  }
  expect(native.showOpenDialog).not.toHaveBeenCalled();
  expect(native.showMessageBox).not.toHaveBeenCalled();
  native.showOpenDialog.mockResolvedValueOnce({canceled:true,filePaths:[src]});
  expect(await run(pick)).toEqual({value:null});
  access(false,true);
  expect(await run(pick)).toHaveProperty('error');
  for(const name of ['../test','C:\\test','//test','CON','name.exe:stream','.','x\n.txt','x.','x\0y','a/b']){
    expect(await run({...save,name})).toHaveProperty('error');
  }
  expect(native.showSaveDialog).not.toHaveBeenCalled();
  native.showSaveDialog.mockResolvedValueOnce({canceled:true,filePath:out});
  expect(await run(save)).toEqual({value:null});
  hide();
  expect(await run(save)).toHaveProperty('error');
  expect(native.showSaveDialog).toHaveBeenCalledTimes(1);
  expect(temps()).toEqual([]);
});

it('returns lazy, per-panel handles and only the requested bytes, detects replacement and rejects invalid offsets',async()=>{
  const {access,panel,run,open}=fixture();
  access();
  native.showOpenDialog.mockResolvedValueOnce({canceled:false,filePaths:[src,out]});
  const files=await selected(panel);
  expect(files).toHaveLength(2);
  expect(JSON.stringify(files)).not.toContain(root);
  expect(files[0]).toMatchObject({name:'source.csv',size:6,contentType:'text/csv'});
  const h=files[0].handle;
  expect(await open().request(read(h))).toHaveProperty('error');
  expect(await run(write(h))).toHaveProperty('error');
  for(const invalid of [read(h,-1),read(h,0,0),read(h,7),read(h,0,262145),read(h,0,NaN),read(h,1.5)]){
    expect(await run(invalid)).toHaveProperty('error');
  }
  expect(await run(read(h))).toEqual({value:{bytes:new Uint8Array([97,98,99]),eof:false}});
  expect(await run(read(h,5))).toEqual({value:{bytes:new Uint8Array([102]),eof:true}});
  expect(await run(read(h,6))).toEqual({value:{bytes:new Uint8Array(),eof:true}});
  fs.writeFileSync(src,'secret-change');
  const result=await run(read(h));
  expect(result).toHaveProperty('error');
  expect(JSON.stringify(result)).not.toContain('secret');
  expect(await run(cancel(files[1].handle))).toEqual({value:null});
  expect(await run(read(files[1].handle))).toHaveProperty('error');
});

it('compares Windows path and handle metadata without conflating a different file id or birth time',async()=>{
  const file=await fs.promises.open(src,'r');
  try{
    const opened=await file.stat({bigint:true});
    const pathInfo=fs.lstatSync(src,{bigint:true});
    const otherVolume=Object.assign(Object.create(pathInfo),{dev:0n});
    const openVolume=Object.assign(Object.create(opened),{dev:123n});
    expect(matchesOpenFile(otherVolume,openVolume)).toBe(process.platform==='win32');
    expect(matchesOpenFile(Object.assign(Object.create(pathInfo),{dev:456n}),openVolume)).toBe(false);
    expect(matchesOpenFile(Object.assign(Object.create(pathInfo),{ino:opened.ino+1n}),opened)).toBe(false);
    expect(matchesOpenFile(Object.assign(Object.create(pathInfo),{birthtimeNs:opened.birthtimeNs+1n}),opened)).toBe(false);
  }finally{await file.close();}
});

it('streams with large offsets without reading a whole file',async()=>{
  const {panel,run,access}=fixture();
  access();
  const offset=2**31+37;
  const fd=fs.openSync(src,'r+');
  try{fs.writeSync(fd,Buffer.from('tail'),0,4,offset);}finally{fs.closeSync(fd);}
  const [large]=await selected(panel);
  expect(large.size).toBe(offset+4);
  expect(await run(read(large.handle,offset,4))).toEqual({value:{bytes:new Uint8Array([116,97,105,108]),eof:true}});
});

it('enforces sequential writes, declared length, single finish and no implicit overwrite before commit',async()=>{
  const {access,panel,open,run}=fixture();
  access();
  const handle=await target(panel);
  expect(await open().request(write(handle))).toHaveProperty('error');
  expect(await run(read(handle))).toHaveProperty('error');
  for(const invalid of [write(handle,'x',-1),write(handle,'x',1),write(handle,''),write(handle,'long'),
    {...write(handle),bytes:'data'}, {...write(handle),bytes:new Uint8Array(262145)}]){
    expect(await run(invalid)).toHaveProperty('error');
  }
  expect(await run(write(handle,'ab'))).toEqual({value:{written:2,nextOffset:2}});
  expect(await run(write(handle,'a'))).toHaveProperty('error');
  expect(await run(finish(handle))).toHaveProperty('error');
  expect(fs.readFileSync(out,'utf8')).toBe('original');
  expect(await run(write(handle,'c',2))).toEqual({value:{written:1,nextOffset:3}});
  expect(fs.readFileSync(out,'utf8')).toBe('original');
  expect(await run(finish(handle))).toEqual({value:null});
  expect(await run(finish(handle))).toHaveProperty('error');
  expect(fs.readFileSync(out,'utf8')).toBe('abc');
  expect(temps()).toEqual([]);
});

it('keeps changed, cancelled and revoked targets intact, clears temp files and never revives handles',async()=>{
  const {access,panel,run}=fixture();
  access();
  const [source]=await selected(panel);
  for(const action of ['cancel','changed','revoke','close']){
    const h=await target(panel);
    expect(await run(write(h))).toHaveProperty('value');
    if(action==='cancel')expect(await run(cancel(h))).toEqual({value:null});
    if(action==='changed')fs.writeFileSync(out,'changed elsewhere');
    if(action==='revoke'){
      access(true,false);
      await panel.revoke('files:write');
      access();
      expect(await run(read(source.handle))).toHaveProperty('value');
    }
    if(action==='close')await panel.close();
    expect(await run(finish(h))).toHaveProperty('error');
    expect(fs.readFileSync(out,'utf8')).toBe(action==='cancel'?'original':'changed elsewhere');
    expect(temps()).toEqual([]);
  }
  expect(await run(read(source.handle))).toHaveProperty('error');
});

it('rejects late native selections after the panel hides or permissions are reissued',async()=>{
  const {run,access,hide}=fixture();
  access();
  let done!:()=>void;
  native.showOpenDialog.mockImplementationOnce(()=>new Promise(resolve=>{
    done=()=>resolve({canceled:false,filePaths:[src]});
  }));
  const pending=run(pick);
  expect(await run(pick)).toHaveProperty('error');
  access(false,true);
  access();
  done();
  expect(await pending).toHaveProperty('error');
  native.showSaveDialog.mockImplementationOnce(async()=>{hide();return {canceled:false,filePath:out};});
  expect(await run(save)).toHaveProperty('error');
  expect(temps()).toEqual([]);
});

it('invalidates a save while it is flushing and rejects overlapping writes and duplicate destinations',async()=>{
  const {access,panel,run}=fixture();
  access();
  const h=await target(panel);
  expect(await run(save)).toHaveProperty('error');
  const first=run(write(h));
  expect(await run(write(h))).toHaveProperty('error');
  expect(await first).toHaveProperty('value');
  const finishing=run(finish(h));
  access(true,false);
  await panel.revoke('files:write');
  expect(await finishing).toHaveProperty('error');
  expect(fs.readFileSync(out,'utf8')).toBe('original');
  expect(temps()).toEqual([]);
});

it('discards a late read after revocation and never returns bytes from another panel',async()=>{
  const {access,panel,run}=fixture();
  access();
  const [source]=await selected(panel);
  const pending=run(read(source.handle));
  await panel.revoke('files:read');
  const stale=await pending;
  expect(stale).toHaveProperty('error');
  expect(stale).not.toHaveProperty('value');
  expect(await run(read(source.handle))).toHaveProperty('error');
});

it('rejects links and never includes the absolute path of a failed native selection',async()=>{
  const {access,run}=fixture();
  access();
  const link=path.join(root,'private-hard-link');
  fs.linkSync(out,link);
  expect(await run(save)).toHaveProperty('error');
  expect(temps()).toEqual([]);
  native.showOpenDialog.mockResolvedValueOnce({canceled:false,filePaths:[src,path.join(root,'my-secret-file')]});
  const failed=await run(pick);
  expect(failed).toHaveProperty('error');
  expect(JSON.stringify(failed)).not.toContain('my-secret-file');
  expect(failed).not.toHaveProperty('value');
});

it('supports empty outputs and size-free saves, without leaving temp files on a rename failure',async()=>{
  const {access,panel,run}=fixture();
  access();
  const empty=value(await run({...save,size:0}));
  if(!empty || !('handle' in empty))throw Error('no target');
  expect(await run(finish(empty.handle))).toEqual({value:null});
  expect(fs.statSync(out).size).toBe(0);
  const streamed=value(await run({op:'beginSave',name:'new.bin'}));
  if(!streamed || !('handle' in streamed))throw Error('no target');
  expect(await run(write(streamed.handle))).toHaveProperty('value');
  vi.spyOn(fs.promises,'rename').mockRejectedValueOnce(Error('private-path'));
  const result=await run(finish(streamed.handle));
  expect(result).toHaveProperty('error');
  expect(JSON.stringify(result)).not.toContain('private-path');
  expect(fs.statSync(out).size).toBe(0);
  expect(temps()).toEqual([]);
  await panel.close();
});

it('expands consented folder drops with stable relative names, excludes links and hidden files and reports limits',async()=>{
  const {panel,access,run}=fixture();
  access();
  const folder=path.join(root,'orders');
  const nested=path.join(folder,'folder');
  fs.mkdirSync(path.join(nested,'.git'),{recursive:true});
  fs.writeFileSync(path.join(nested,'.git','config'),'sensitive');
  fs.writeFileSync(path.join(folder,'.env'),'secret');
  fs.writeFileSync(path.join(nested,'part.txt'),'data');
  fs.symlinkSync(root,path.join(folder,'loop'),'junction');
  fs.mkdirSync(path.join(folder,'a/b/c/d/e/f/g/h/i'),{recursive:true});
  native.showMessageBox.mockResolvedValueOnce({response:0});
  expect(await panel.drop([folder])).toEqual({value:null});
  const result=value(await panel.drop([folder,src]));
  expect(result).toMatchObject({truncated:true,dropId:expect.any(String)});
  expect(JSON.stringify(result)).not.toContain(root);
  expect(result?.files.map(f=>f.relativePath).sort()).toEqual(['orders/folder/part.txt','source.csv']);
  const part=result!.files.find(f=>f.name==='part.txt')!;
  expect(await run(read(part.handle))).toHaveProperty('value');
  fs.unlinkSync(path.join(nested,'part.txt'));
  expect(await run(read(part.handle))).toHaveProperty('error');
  await panel.revoke('files:read');
  expect(await run(read(result!.files.find(f=>f.name==='source.csv')!.handle))).toHaveProperty('error');
});

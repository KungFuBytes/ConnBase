import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import type {FilesystemDeclaration} from '../sdk';
import type {FilesystemProvider} from '../sdk/driver';
import {VirtualBrowser,verifyProviders} from '../src/main/drivers/virtualBrowser';
import {fileChunkBytes} from '../src/shared/utils/panelFiles';

const root='box://work/',name='remote.bin',uri=root+name;
const definition:FilesystemDeclaration={scope:'connection',id:'work',rootUri:root,label:'文件',capabilities:['read','write','download','upload']};
const data=Buffer.alloc(5*1024*1024+37,87);
data[data.length-1]=255;
let dir:string,local:string;
beforeEach(()=>{dir=mkdtempSync(join(tmpdir(),'virtual-stream-'));local=join(dir,name);});
afterEach(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}));
const get={op:'download',name,requestId:'get-id'} as const;
const put={op:'upload',requestId:'put-id'} as const;

async function setup(readOnly=false){
  const open=vi.fn(async()=>local),save=vi.fn(async(_name:string)=>local),progress=vi.fn(),confirm=vi.fn(async(_detail:string)=>true);
  let bytes=0;
  const provider:FilesystemProvider={
    list:async()=>({entries:[{name,uri,kind:'file',size:data.length}]}),
    read:async()=>({dataBase64:'WA==',truncated:true,etag:'v1'}),
    write:async()=>({success:true}),
    download:vi.fn(async({offset,maxBytes})=>({offset,size:data.length,etag:'v1',bytes:new Uint8Array(data.subarray(offset,offset+maxBytes))})),
    upload:vi.fn(async input=>{
      if(input.phase==='commit')return {success:true};
      if(input.phase==='abort')return {aborted:true as const};
      if(input.phase==='chunk')bytes+=input.bytes.byteLength;
      return {nextOffset:bytes};
    }),
  };
  const view=new VirtualBrowser('a',definition,provider,readOnly,()=>{},confirm,{open,save,progress});
  await view.command({op:'list'});
  return {view,provider,open,save,progress,confirm};
}

it('downloads bounded ranges even in read-only mode and never sends a local path to the provider or renderer',async()=>{
  const {view,provider,open,progress}=await setup(true);
  await expect(view.command(put)).rejects.toThrow();
  expect(open).not.toHaveBeenCalled();
  writeFileSync(local,'original');
  expect(await view.command(get)).toEqual({type:'downloaded',name,size:data.length});
  expect(readFileSync(local).equals(data)).toBe(true);
  const calls=vi.mocked(provider.download!).mock.calls;
  expect(calls.length).toBe(Math.ceil(data.length/fileChunkBytes));
  expect(calls[0][0]).toEqual({providerId:'work',connectionId:'a',uri,offset:0,maxBytes:fileChunkBytes});
  expect(calls[1][0]).toMatchObject({etag:'v1',offset:fileChunkBytes});
  expect(progress.mock.lastCall?.[0]).toMatchObject({requestId:get.requestId,size:data.length,done:data.length});
  expect(JSON.stringify(progress.mock.calls)).not.toContain('bytes');
  expect(JSON.stringify(progress.mock.calls)).not.toContain('connbase-');
});

it('discards partial output on mixed versions, missing data, shifted offsets, size changes or invalid responses',async()=>{
  const {view,provider}=await setup();
  for(const patch of [{etag:'v2'},{etag:''},{size:12},{offset:0},{bytes:new Uint8Array(0)},
    {bytes:new Uint8Array(fileChunkBytes+1)},{bytes:'wrong'},{extra:true}]){
    writeFileSync(local,'keep');
    const download=vi.mocked(provider.download!);
    const good={size:data.length,etag:'v1',bytes:new Uint8Array(fileChunkBytes)};
    download.mockResolvedValueOnce({...good,offset:0}).mockResolvedValueOnce({...good,offset:fileChunkBytes,...patch} as never);
    await expect(view.command(get)).rejects.toThrow();
    expect(readFileSync(local,'utf8')).toBe('keep');
    expect(readdirSync(dir)).toEqual([name]);
  }
});

it('does not publish to a changed local destination, on cancellation or after view revocation',async()=>{
  const {view,progress}=await setup();
  writeFileSync(local,'original');
  progress.mockImplementationOnce(()=>writeFileSync(local,'another-writer'));
  await expect(view.command(get)).rejects.toThrow();
  progress.mockImplementationOnce(()=>view.cancel(get.requestId));
  expect(await view.command(get)).toEqual({type:'cancelled'});
  progress.mockImplementationOnce(()=>view.close());
  await expect(view.command(get)).rejects.toThrow();
  expect(readFileSync(local,'utf8')).toBe('another-writer');
  expect(readdirSync(dir)).toEqual([name]);
});

it('stages an explicit overwrite, pins its version, sends ordered blocks then commits, and handles an empty new file',async()=>{
  writeFileSync(local,data);
  const {view,provider,open,confirm}=await setup();
  const upload=vi.mocked(provider.upload!);
  confirm.mockResolvedValueOnce(false);
  expect(await view.command(put)).toEqual({type:'cancelled'});
  expect(upload).not.toHaveBeenCalled();
  expect(await view.command(put)).toEqual({type:'changed'});
  expect(confirm.mock.calls[1][0]).toContain('覆盖');
  const frames=upload.mock.calls.map(([frame])=>frame);
  expect(frames[0]).toMatchObject({phase:'begin',size:data.length,create:false,overwrite:true,etag:'v1',uri});
  expect(frames.at(-1)).toMatchObject({phase:'commit',uri});
  expect(new Set(frames.map(f=>f.transferId)).size).toBe(1);
  expect(frames[0].transferId).not.toBe(put.requestId);
  let offset=0;
  for(const part of frames.slice(1,-1)){
    if(part.phase!=='chunk')throw Error('expected chunk');
    expect(part.offset).toBe(offset);
    expect(part.bytes.byteLength).toBeLessThanOrEqual(fileChunkBytes);
    expect(Buffer.from(part.bytes).equals(data.subarray(offset,offset+part.bytes.length))).toBe(true);
    offset+=part.bytes.byteLength;
  }
  expect(offset).toBe(data.length);
  const empty=join(dir,'empty.bin');
  writeFileSync(empty,'');open.mockResolvedValueOnce(empty);
  await view.command({op:'list'});
  upload.mockClear().mockResolvedValueOnce({nextOffset:0});
  expect(await view.command(put)).toEqual({type:'changed'});
  expect(upload.mock.calls[0][0]).toMatchObject({phase:'begin',size:0,create:true,overwrite:false,uri:root+'empty.bin'});
  expect(upload.mock.calls.map(([frame])=>frame.phase)).toEqual(['begin','commit']);
});

it('aborts remote staging for source changes, bad acknowledgments, cancellation and disconnect',async()=>{
  for(const reason of ['source','ack','cancel','disconnect']){
    const {view,provider,progress}=await setup();
    const upload=vi.mocked(provider.upload!);
    writeFileSync(local,data);
    if(reason==='ack')upload.mockResolvedValueOnce({nextOffset:0}).mockResolvedValueOnce({nextOffset:17});
    progress.mockImplementationOnce(()=>{
      if(reason==='source')writeFileSync(local,'changed');
      if(reason==='cancel')view.cancel(put.requestId);
      if(reason==='disconnect')view.close();
    });
    if(reason==='cancel')expect(await view.command(put)).toEqual({type:'cancelled'});
    else await expect(view.command(put)).rejects.toThrow();
    const frames=upload.mock.calls.map(([frame])=>frame);
    expect(frames.at(-1)?.phase).toBe('abort');
    expect(frames.some(frame=>frame.phase==='commit')).toBe(false);
  }
});

it('requires declared methods, rejects extra paths or forged identities and blocks an unversioned replacement',async()=>{
  const {view,provider,open,save}=await setup();
  expect(()=>verifyProviders([definition],{work:provider})).not.toThrow();
  expect(()=>verifyProviders([definition],{work:{...provider,upload:undefined}})).toThrow();
  expect(()=>verifyProviders([{...definition,capabilities:['read','write']}],{work:provider})).toThrow();
  for(const cmd of [{...put,path:local},{...get,uri},{...put,requestId:''},{...get,name:'other'}])
    await expect(view.command(cmd)).rejects.toThrow();
  expect(open).not.toHaveBeenCalled();expect(save).not.toHaveBeenCalled();
  writeFileSync(local,'new');
  provider.read=async()=>({dataBase64:'',truncated:false});
  await expect(view.command(put)).rejects.toThrow();
  expect(provider.upload).not.toHaveBeenCalled();
});

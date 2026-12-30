import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {BrowserWindow} from 'electron';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {ExtensionGrants} from '../src/main/plugins/extensionGrants';
import {PanelClipboard} from '../src/main/plugins/panelClipboard';
import {parsePublishManifest} from '../src/main/tools/localTools';
import {code,extensionBase,runtimes} from './fixtures/toolPackage';

const host=vi.hoisted(()=>({
  readText:vi.fn(),writeText:vi.fn(),writeImage:vi.fn(),createFromBuffer:vi.fn(),showMessageBox:vi.fn()
}));
vi.mock('electron',()=>({clipboard:host,nativeImage:host,dialog:host}));
const owner={} as BrowserWindow;
const read={op:'readText'},write={op:'writeText',text:'本机测试文本'};
const services=['clipboard:read','clipboard:write'];
const parse=(permissions=['ui:panel',...services])=>parsePublishManifest({
  ...extensionBase,kind:'tool',permissions,
  extension:{runtime:{...runtimes.quickjs,services},ui:true,ai:false},
},code,Buffer.from('<p>Example</p>'),'a'.repeat(64));
let dir:string;
beforeEach(()=>{
  vi.resetAllMocks();
  dir=mkdtempSync(join(tmpdir(),'cb-panel-clipboard-'));
  host.showMessageBox.mockResolvedValue({response:1});
  host.readText.mockReturnValue('only-in-clipboard');
});
afterEach(()=>rmSync(dir,{recursive:true,force:true}));

function fixture(){
  const tool=parse();
  const grants=new ExtensionGrants(dir);
  const bridge=new PanelClipboard(grants);
  let visible=true;
  return {grants,tool,hide(){visible=false;},
    request:(req:unknown)=>bridge.request(owner,tool,req,()=>visible)};
}

it('requires exact permissions, an independent grant and one decision for each read or write',async()=>{
  expect(()=>parse(['ui:panel','clipboard:read'])).toThrow();
  expect(()=>parse(['ui:panel',...[...services].reverse()])).toThrow();
  const {request,grants,tool}=fixture();
  expect(await request(read)).toHaveProperty('error');
  grants.grant(tool,'clipboard:write',true);
  expect(await request(read)).toHaveProperty('error');
  expect(host.showMessageBox).not.toHaveBeenCalled();
  expect(await request(write)).toEqual({value:null});
  expect(host.writeText).toHaveBeenCalledWith(write.text);
  grants.grant(tool,'clipboard:read',true);
  host.showMessageBox.mockResolvedValueOnce({response:0});
  expect(await request(read)).toHaveProperty('error');
  expect(host.readText).not.toHaveBeenCalled();
  expect(await request(read)).toEqual({value:'only-in-clipboard'});
  expect(host.showMessageBox).toHaveBeenCalledTimes(3);
  for(const [,opts] of host.showMessageBox.mock.calls){
    expect(opts).toMatchObject({cancelId:0,defaultId:0});
    expect(opts.detail).toContain(tool.id);
    expect(opts.detail).not.toContain('only-in-clipboard');
  }
  grants.grant(tool,'clipboard:write',false);
  expect(await request(write)).toHaveProperty('error');
  expect(host.writeText).toHaveBeenCalledTimes(1);
});

it('drops a late approval after hiding or revoking and rejects a concurrent request',async()=>{
  for(const action of ['hide','revoke']){
    const {request,grants,tool,hide}=fixture();
    grants.grant(tool,'clipboard:read',true);
    let finish!:()=>void;
    host.showMessageBox.mockImplementationOnce(()=>new Promise(resolve=>{finish=()=>resolve({response:1});}));
    const first=request(read);
    expect(await request(read)).toHaveProperty('error');
    if(action==='hide')hide();
    else{
      grants.grant(tool,'clipboard:read',false);
      grants.grant(tool,'clipboard:read',true);
    }
    finish();
    expect(await first).toHaveProperty('error');
    grants.clear(tool.id);
  }
  expect(host.showMessageBox).toHaveBeenCalledTimes(2);
  expect(host.readText).not.toHaveBeenCalled();
});

it('rejects malformed or oversized requests and never discloses rejected clipboard contents or native errors',async()=>{
  const {request,grants,tool,hide}=fixture();
  grants.grant(tool,'clipboard:read',true);
  grants.grant(tool,'clipboard:write',true);
  for(const bad of [null,{},'readText',{...read,id:'other'},{...read,op:'readImage'}, {...write,key:'x'},
    ...['','a\0b','中'.repeat(90_000),true,{}].map(text=>({...write,text})),
    ...[new Uint8Array(160),new Uint8Array(2*1024*1024+1),'png'].map(png=>({op:'writePng',png}))]){
    expect(await request(bad)).toHaveProperty('error');
  }
  expect(host.showMessageBox).not.toHaveBeenCalled();
  expect(host.writeText).not.toHaveBeenCalled();
  expect(host.writeImage).not.toHaveBeenCalled();
  for(const text of ['SECRET'.repeat(45_000),'SECRET\0','']){
    host.readText.mockReturnValueOnce(text);
    const result=await request(read);
    expect(result).toHaveProperty('error');
    expect(JSON.stringify(result)).not.toContain('SECRET');
  }
  host.readText.mockImplementationOnce(()=>{throw Error('SECRET');});
  const result=await request(read);
  expect(result).toHaveProperty('error');
  expect(JSON.stringify(result)).not.toContain('SECRET');
  hide();
  expect(await request(write)).toHaveProperty('error');
  expect(host.writeText).not.toHaveBeenCalled();
});

it('only decodes bounded PNG data after approval and keeps image writes separate from text',async()=>{
  const {request,grants,tool}=fixture();
  const bytes=readFileSync('public/connbase.png');
  const png=Buffer.concat([Buffer.alloc(3),bytes]).subarray(3);
  const image={isEmpty:()=>false,getSize:()=>({width:png.readUInt32BE(16),height:png.readUInt32BE(20)})};
  const req={op:'writePng',png};
  grants.grant(tool,'clipboard:write',true);
  const huge=Buffer.from(png);
  huge.writeUInt32BE(65535,16);
  expect(await request({...req,png:huge})).toHaveProperty('error');
  expect(host.showMessageBox).not.toHaveBeenCalled();
  host.showMessageBox.mockResolvedValueOnce({response:0});
  expect(await request(req)).toHaveProperty('error');
  expect(host.createFromBuffer).not.toHaveBeenCalled();
  host.createFromBuffer.mockReturnValueOnce({isEmpty:()=>true}).mockReturnValueOnce(image);
  expect(await request(req)).toHaveProperty('error');
  expect(await request(req)).toEqual({value:null});
  expect(host.createFromBuffer).toHaveBeenLastCalledWith(bytes);
  expect(host.writeImage).toHaveBeenCalledTimes(1);
  expect(host.writeImage).toHaveBeenCalledWith(image);
  expect(host.writeText).not.toHaveBeenCalled();
  expect(host.readText).not.toHaveBeenCalled();
});

import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {ExtensionGrants} from '../src/main/plugins/extensionGrants';
import {parsePublishManifest} from '../src/main/tools/localTools';
import {code,extensionBase,runtimes} from './fixtures/toolPackage';

const native=vi.hoisted(()=>({showMessageBox:vi.fn(),send:vi.fn()}));
vi.mock('electron',()=>({dialog:native}));
vi.mock('../src/main/plugins/panelHttps',async importOriginal=>({
  ...await importOriginal<typeof import('../src/main/plugins/panelHttps')>(),sendPanelRequest:native.send
}));
import {PanelNetwork} from '../src/main/plugins/panelNetwork';
import type {BrowserWindow} from 'electron';

const first='network:https://api.example.org',second='network:https://cdn.example.org:8443';
const parse=(services:string[]=[first,second],permissions=['ui:panel',...services])=>parsePublishManifest({
  ...extensionBase,kind:'tool',permissions,
  extension:{runtime:{...runtimes.quickjs,services},ui:true,ai:false},
},code,Buffer.from('<p>Example</p>'),'a'.repeat(64));
let dir:string;
beforeEach(()=>{
  vi.resetAllMocks();
  dir=mkdtempSync(join(tmpdir(),'cb-panel-network-'));
});
afterEach(()=>rmSync(dir,{recursive:true,force:true}));

it('scopes persisted grants to each exact HTTPS origin and package, independent of other channels',()=>{
  const tool=parse(),grants=new ExtensionGrants(dir);
  expect(grants.state(tool)).toMatchObject({[first]:false,[second]:false,ai:false,mcp:false,cli:false});
  grants.grant(tool,first,true);
  expect(()=>grants.grant(tool,'network:https://api.example.org:444',true)).toThrow();
  const loaded=new ExtensionGrants(dir);
  expect(loaded.state(tool)).toMatchObject({[first]:true,[second]:false});
  expect(loaded.state({...tool,scriptHash:'b'.repeat(64)})[first]).toBe(false);
  const pin=loaded.pin(tool,first);
  loaded.grant(tool,second,true);
  expect(pin()).toBe(true);
  loaded.grant(tool,first,false);
  loaded.grant(tool,first,true);
  expect(pin()).toBe(false);
  expect(loaded.pin(tool,second)()).toBe(true);
});

it('accepts up to 64 unique canonical origins and rejects aliases, wildcards, local names, ports, tokens and reordering',()=>{
  const all=Array.from({length:64},(_,i)=>'network:https://p'+i+'.example.org');
  expect(()=>parse([...all,'events:queries','files:read'])).not.toThrow();
  expect(()=>parse([...all,first])).toThrow();
  expect(()=>parse([first,first])).toThrow();
  expect(()=>parse([first,second],['ui:panel',second,first])).toThrow();
  expect(()=>parse([first],['ui:panel',second])).toThrow();
  for(const suffix of ['/','/path','#hash','?token=test',':443',':0001',':0',':65536','.','\n']){
    expect(()=>parse([first+suffix])).toThrow();
  }
  for(const v of ['network:*','network:http://api.example.org','network:HTTPS://api.example.org','net:https://api.example.org',
    ...['*.example.org','a.b.local','service.internal','service.localhost','localhost','host','127.0.0.1','0x7f000001','[::1]',
      'user:pass@host.tld','A.example.org','-a.example.org','bad..example.org','a'.repeat(64)+'.org'].map(host=>'network:https://'+host)]){
    expect(()=>parse([v])).toThrow();
  }
});

const get={url:'https://api.example.org/data?limit=10',method:'GET'};
const reply={status:200,contentType:'text/plain',bytes:new Uint8Array([65])};
function fixture(){
  const tool=parse(),grants=new ExtensionGrants(dir);
  let visible=true;
  native.showMessageBox.mockResolvedValue({response:1});
  native.send.mockResolvedValue(reply);
  const bridge=new PanelNetwork({} as BrowserWindow,tool,grants,()=>visible);
  return {tool,grants,bridge,hide(){visible=false;}};
}

it('rejects undeclared origins, credentials, malformed, oversized and non-simple requests before any prompt',async()=>{
  const {bridge,grants,tool}=fixture();
  grants.grant(tool,first,true);
  for(const url of ['https://evil.example.org','https://api.example.org:7777/path','https://user@api.example.org/',
      'https://api.example.org/../path',get.url+'#fragment',get.url+'\\foo',get.url+'?secret=\n',get.url+'a'.repeat(1100)]){
    expect(await bridge.request('bad',{...get,url})).toHaveProperty('error');
  }
  for(const fields of [{body:'data'},{method:'PUT'},{cookies:true},{headers:{}},{method:'POST'},
      {method:'POST',body:'文'.repeat(1024)},{method:'POST',body:'\u202eabc'}]){
    expect(await bridge.request('bad',{...get,...fields})).toHaveProperty('error');
  }
  expect(await bridge.request(' ',get)).toHaveProperty('error');
  expect(native.showMessageBox).not.toHaveBeenCalled();
  expect(native.send).not.toHaveBeenCalled();
});

it('asks about the full destination and body each time, defaults to cancel, and sanitizes transport failures',async()=>{
  const {bridge,grants,tool}=fixture();
  expect(await bridge.request('a',get)).toHaveProperty('error');
  expect(native.showMessageBox).not.toHaveBeenCalled();
  grants.grant(tool,first,true);
  native.showMessageBox.mockResolvedValueOnce({response:0});
  expect(await bridge.request('a',get)).toEqual({value:null});
  expect(native.send).not.toHaveBeenCalled();
  const req={...get,method:'POST',body:'test value\n下一行'};
  expect(await bridge.request('b',req)).toEqual({value:reply});
  expect(native.showMessageBox).toHaveBeenCalledTimes(2);
  const opts=native.showMessageBox.mock.calls[1][1];
  expect(opts).toMatchObject({cancelId:0,defaultId:0});
  for(const item of ['POST',get.url,tool.id,'test value'])expect(opts.detail).toContain(item);
  native.send.mockRejectedValueOnce(Error('secret token '+get.url));
  const result=await bridge.request('c',get);
  expect(result).toHaveProperty('error');
  expect(JSON.stringify(result)).not.toMatch(/token|example|limit/);
  native.send.mockRejectedValueOnce(Object.assign(Error('secret token'),{code:'ERR_TLS_CERT_ALTNAME_INVALID'}));
  expect(await bridge.request('d',get)).toEqual({error:expect.stringMatching(/证书/)});
  native.send.mockRejectedValueOnce(Object.assign(Error('secret token'),{code:'ENOTFOUND'}));
  expect(await bridge.request('e',get)).toEqual({error:expect.stringMatching(/域名解析/)});
});

it('prevents a new grant from reviving an earlier confirmation and rejects concurrent requests',async()=>{
  const {tool,grants,bridge}=fixture();
  grants.grant(tool,first,true);
  const before=bridge.request('before',get);
  const other=bridge.request('other',get);
  grants.grant(tool,first,false);
  grants.grant(tool,first,true);
  expect(await other).toHaveProperty('error');
  expect(await before).toHaveProperty('error');
  expect(native.send).not.toHaveBeenCalled();
  expect(await bridge.request('after',get)).toEqual({value:reply});
});

it.each(['cancel','revoke','hide','close','timeout'])('drops late bytes on %s and cancels the matching request',async cause=>{
  const {tool,grants,bridge,hide}=fixture();
  grants.grant(tool,first,true);
  let resolve!:(value:typeof reply)=>void;
  const promise=new Promise<typeof reply>(done=>{resolve=done;});
  native.send.mockReturnValueOnce(promise);
  vi.useFakeTimers();
  try{
    const pending=bridge.request('id',get);
    await Promise.resolve();
    const signal=native.send.mock.calls[0][1] as AbortSignal;
    bridge.revoke(second);
    bridge.cancel('other');
    expect(signal.aborted).toBe(false);
    if(cause==='cancel')bridge.cancel('id');
    if(cause==='revoke')bridge.revoke(first);
    if(cause==='hide')hide();
    if(cause==='close')bridge.close();
    if(cause==='timeout')vi.advanceTimersByTime(15_001);
    if(cause!=='hide')expect(signal.aborted).toBe(true);
    resolve(reply);
    expect(await pending).toHaveProperty('error');
    expect(vi.getTimerCount()).toBe(0);
    if(cause==='close'||cause==='hide')expect(await bridge.request('b',get)).toHaveProperty('error');
  }finally{vi.useRealTimers();}
});

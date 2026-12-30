import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {ExtensionGrants} from '../src/main/plugins/extensionGrants';
import {parsePublishManifest} from '../src/main/tools/localTools';
import {code,extensionBase,runtimes} from './fixtures/toolPackage';

import type {BrowserWindow} from 'electron';
import {browserTarget} from '../src/shared/utils/panelBrowser';
import {PanelBrowser} from '../src/main/plugins/panelBrowser';

const prompt=vi.hoisted(()=>({confirm:vi.fn(),open:vi.fn()}));
vi.mock('electron',()=>({shell:{openExternal:prompt.open}}));
vi.mock('../src/main/plugins/linkConsent',()=>({confirmBrowserLink:prompt.confirm}));

const first='browser:https://docs.example.org',second='browser:http://[::1]:8080';
const network='network:https://docs.example.org';
const parse=(services:string[]=[first,second],permissions=['ui:panel',...services])=>parsePublishManifest({
  ...extensionBase,kind:'tool',permissions,
  extension:{runtime:{...runtimes.quickjs,services},ui:true,ai:false},
},code,Buffer.from('<p>Example</p>'),'a'.repeat(64));
let dir:string;
beforeEach(()=>{
  vi.resetAllMocks();
  dir=mkdtempSync(join(tmpdir(),'cb-panel-browser-'));
});
afterEach(()=>rmSync(dir,{recursive:true,force:true}));

it('keeps browser approvals independent from network access, other ports and a replacement package',()=>{
  const tool=parse([first,network,second]),grants=new ExtensionGrants(dir);
  grants.grant(tool,network,true);
  expect(grants.state(tool)).toMatchObject({[first]:false,[network]:true,[second]:false,cli:false,mcp:false,ai:false});
  grants.grant(tool,first,true);
  grants.grant(tool,network,false);
  const loaded=new ExtensionGrants(dir);
  expect(loaded.state(tool)).toMatchObject({[first]:true,[network]:false,[second]:false});
  expect(loaded.state({...tool,scriptHash:'b'.repeat(64)})[first]).toBe(false);
  expect(()=>loaded.grant(tool,'browser:https://docs.example.org:8080',true)).toThrow();
});

it('accepts eight exact HTTP(S) origins independently of the network quota and checks service order',()=>{
  const sites=[first,second,'browser:http://localhost','browser:https://[2001:db8::1]','browser:http://127.0.0.1:3000',
    'browser:https://docs.example.org:80','browser:http://docs.example.org:443','browser:https://example.org:65535'];
  const networkSites=Array.from({length:64},(_,i)=>'network:https://api'+i+'.example.org');
  expect(()=>parse([...sites,...networkSites,'files:read'])).not.toThrow();
  expect(()=>parse([...sites,'browser:https://extra.example.org'])).toThrow();
  expect(()=>parse([first,first])).toThrow();
  expect(()=>parse([first],['ui:panel',network])).toThrow();
  expect(()=>parse([first,second],['ui:panel',second,first])).toThrow();
});

it('rejects invalid, non-canonical and credential-bearing browser service declarations',()=>{
  for(const v of ['open:https://docs.example.org','browser:*','browser:ftp://docs.example.org','browser:http://example.org:80',
    ...['/','/path','?q=1','#hash',':443',':0',':01',':65536','.','\n'].map(x=>first+x),
    ...['*.example.org','user@example.org','u:p@example.org','@example.org','host%2eexample.org','UPPER.org','-a.b',
      'bad..example.org','::1','[::01]','[::1%1]','[0:0:0:0:0:0:0:1]','127.1','127.00.0.1','2130706433','0x7f000001'
    ].map(x=>'browser:https://'+x)]){
    expect(()=>parse([v]),v).toThrow();
  }
});

it('accepts canonical origins with paths, anchors and queries, and shows the exact encoded destination',()=>{
  expect(browserTarget('https://docs.example.org')).toEqual({service:first,url:'https://docs.example.org/'});
  expect(browserTarget('https://docs.example.org/资料?q=2#top')).toEqual({service:first,
    url:'https://docs.example.org/%E8%B5%84%E6%96%99?q=2#top'});
  expect(browserTarget('http://[::1]:8080/guide#test')).toEqual({service:second,url:'http://[::1]:8080/guide#test'});
  const withCredentials=new URL('https://docs.example.org/');
  withCredentials.username='example';
  withCredentials.password='fixture';
  for(const bad of [null,[],{},123,'file:///x','javascript:alert(1)','mailto:user@example.org','https:example.org',
    'https://docs.example.org@other.org','https://@docs.example.org',withCredentials.href,
    'https://docs.example.org:443/','https://docs.example.org\\other','https://docs.example.org/path\n',
    'https://docs.example.org/%0d%0a','https://docs.example.org/%00','https://docs.example.org/%xy',
    'https://docs.example.org/\u202ecod','https://docs.example.org/a b','https://docs.example.org/"x"',
    'https://docs.example.org/'+'x'.repeat(4096),'https://docs.example.org/'+'中'.repeat(460)]){
    expect(browserTarget(bad)).toBeUndefined();
  }
});

const url='https://docs.example.org/tutorial?a=1&b=2#setup';
function fixture(){
  const tool=parse([first,second,network]),grants=new ExtensionGrants(dir);
  let visible=true;
  const owner={} as BrowserWindow;
  const browser=new PanelBrowser(owner,tool,grants,()=>visible,()=> 'dark');
  const approve=()=>grants.grant(tool,first,true);
  prompt.confirm.mockResolvedValue(true);
  prompt.open.mockResolvedValue(undefined);
  return {browser,grants,tool,owner,hide(){visible=false;},approve};
}

it('rejects HTTP on the native Windows host before asking for permission',async()=>{
  vi.stubEnv('CONNBASE_NATIVE_SHELL','ConnBase.exe');
  try {
    const {browser,grants,tool}=fixture();
    grants.grant(tool,second,true);
    expect(await browser.open('http://[::1]:8080/guide')).toMatchObject({error:expect.stringContaining('HTTPS')});
    expect(prompt.confirm).not.toHaveBeenCalled();
    expect(prompt.open).not.toHaveBeenCalled();
  } finally {vi.unstubAllEnvs()}
});

it('rejects undeclared origins and credentials before prompting, even if network access is granted',async()=>{
  const {browser,grants,tool,approve}=fixture();
  grants.grant(tool,network,true);
  expect(await browser.open(url)).toHaveProperty('error');
  approve();
  for(const other of ['https://docs.example.org.other.org','http://docs.example.org','https://docs.example.org:8443',
    'file:///a','https://user@docs.example.org','https://docs.example.org:443/','//docs.example.org',{}]){
    expect(await browser.open(other)).toHaveProperty('error');
  }
  expect(prompt.confirm).not.toHaveBeenCalled();
  expect(prompt.open).not.toHaveBeenCalled();
});

it('only dispatches each explicitly approved URL once and keeps OS errors out of the guest',async()=>{
  const {browser,tool,owner,approve}=fixture();
  approve();
  prompt.confirm.mockResolvedValueOnce(false);
  expect(await browser.open(url)).toEqual({opened:false});
  expect(prompt.open).not.toHaveBeenCalled();
  expect(await browser.open(url)).toEqual({opened:true});
  expect(prompt.confirm).toHaveBeenCalledWith(owner,tool,{service:first,url},'dark',expect.any(AbortSignal));
  expect(prompt.confirm).toHaveBeenCalledTimes(2);
  expect(prompt.open).toHaveBeenCalledExactlyOnceWith(url);
  prompt.open.mockRejectedValueOnce(Error('private-message '+url));
  const error=await browser.open(url);
  expect(error).toHaveProperty('error');
  expect(JSON.stringify(error)).not.toMatch(/private|example|tutorial/);
});

it.each(['close','hide','revoke','replace','grantAgain'])('does not reuse pending approval after %s',async effect=>{
  const {browser,grants,tool,approve,hide}=fixture();
  approve();
  let done!:(value:boolean)=>void;
  prompt.confirm.mockImplementationOnce(()=>new Promise(resolve=>{done=resolve;}));
  const pending=browser.open(url);
  expect(await browser.open(url)).toHaveProperty('error');
  expect(prompt.confirm).toHaveBeenCalledOnce();
  const signal=prompt.confirm.mock.calls[0][4];
  browser.revoke(second);
  expect(signal.aborted).toBe(false);
  if(effect==='revoke')browser.revoke(first);
  if(effect==='close')browser.close();
  if(effect==='hide')browser.cancel();
  if(effect==='replace')hide();
  if(effect==='grantAgain'){grants.grant(tool,first,false);approve();}
  if(!['grantAgain','replace'].includes(effect))expect(signal.aborted).toBe(true);
  done(true);
  expect(await pending).toEqual({opened:false});
  expect(prompt.open).not.toHaveBeenCalled();
  if(effect==='close'||effect==='replace')expect(await browser.open(url)).toEqual({opened:false});
});

it('never silently truncates long links at the OS limit',async()=>{
  const {browser,approve}=fixture();
  approve();
  const max=process.platform==='win32'?2081:4096;
  const full=url.padEnd(max,'x');
  expect(await browser.open(full)).toEqual({opened:true});
  expect(prompt.open).toHaveBeenCalledWith(full);
  expect(await browser.open(full+'x')).toHaveProperty('error');
  expect(prompt.confirm).toHaveBeenCalledOnce();
});

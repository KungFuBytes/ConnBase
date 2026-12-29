import { testCrypto } from './fixtures/testCrypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import type { ConnectionRegistry } from '../src/main/drivers/registry';
import { LocalToolStore } from '../src/main/tools/localTools';
import { ExtensionGrants, fingerprint, identity } from '../src/main/plugins/extensionGrants';
import { supportsChannel, type PluginChannel } from '../src/shared/types/pluginScript';
import type { LocalTool } from '../src/shared/types/localTools';
import { runtimes } from './fixtures/toolPackage';

const channels:PluginChannel[]=['ai','mcp','cli'];
const tool:LocalTool={
  minAppVersion:'2.0.0-beta.4',
  id:'demo.compute',name:'Compute',author:'Test',description:'Demo',version:'1.0.0',
  enabled:true,filter:{},script:'extension',scriptHash:'a'.repeat(64),
  extension:{runtime:runtimes.quickjs,ui:true,ai:true},
};
const binlog:LocalTool={...tool,id:'demo.events',script:'mysql-binlog',extension:undefined};
let folder:string, file:string, grants:ExtensionGrants;
beforeEach(()=>{
  folder=mkdtempSync(join(tmpdir(),'cb-channels-'));
  file=join(folder,'extension-access.json');
  grants=new ExtensionGrants(folder);
});
afterEach(()=>rmSync(folder,{recursive:true,force:true}));

it('keeps three independent, opt-in channels and invalidates only the revoked pin',()=>{
  expect(grants.state(tool)).toMatchObject({ai:false,mcp:false,cli:false});
  const denied=grants.pin(tool,'ai');
  grants.grant(tool,'ai',true);
  const ai=grants.pin(tool,'ai');
  const name=grants.state(tool).name;
  expect(name).toMatch(/^cb_demo_compute_/);
  grants.grant(tool,'mcp',true);
  const mcp=grants.pin(tool,'mcp');
  grants.grant(tool,'cli',true);
  const cli=grants.pin(tool,'cli');
  expect(denied()).toBe(false);
  expect([ai(),mcp(),cli()]).toEqual([true,true,true]);
  grants.grant(tool,'mcp',false);
  expect(new ExtensionGrants(folder).state(tool)).toMatchObject({ai:true,mcp:false,cli:true,name});
  grants.grant(tool,'mcp',true);
  expect([ai(),mcp(),cli()]).toEqual([true,false,true]);
  expect(grants.pin(tool,'mcp')()).toBe(true);
  grants.clear(tool.id);
  expect([ai(),mcp(),cli()]).toEqual([false,false,false]);
  expect(new ExtensionGrants(folder).state(tool).name).toBeUndefined();
});

it('allows only sandboxed text tools and Binlog analyzers on external channels',()=>{
  for (const runtime of [runtimes.quickjs,runtimes.wasm,runtimes.pipeline]) {
    const item={...tool,extension:{runtime,ai:false,ui:false}};
    expect(channels.map(c=>supportsChannel(item,c))).toEqual([false,true,true]);
    expect(()=>grants.grant(item,'ai',true)).toThrow();
  }
  expect(channels.map(c=>supportsChannel(binlog,c))).toEqual([false,true,true]);
  expect(()=>grants.grant(binlog,'ai',true)).toThrow();
  grants.grant(binlog,'mcp',true);
  expect(grants.state(binlog)).toMatchObject({ai:false,mcp:true,cli:false});
  for (const item of [
    {...binlog,scriptHash:undefined},
    {...binlog,script:undefined,filter:{table:'orders'}},
    {...tool,extension:{...tool.extension!,runtime:runtimes.stdio}},
    {...tool,extension:{...tool.extension!,runtime:runtimes.protocol}},
  ]) {
    for (const channel of channels) {
      expect(supportsChannel(item,channel)).toBe(false);
      expect(()=>grants.grant(item,channel,true)).toThrow();
    }
  }
  expect(()=>grants.grant(tool,'__proto__' as PluginChannel,true)).toThrow();
  expect(()=>grants.grant(tool,'cli','true' as unknown as boolean)).toThrow();
});

it('grants are bound to the exact package and version',()=>{
  grants.grant(tool,'cli',true);
  const replacement={...tool,scriptHash:'b'.repeat(64)};
  for (const item of [{...tool,enabled:false},replacement,{...tool,version:'1.0.1'}]) {
    expect(grants.state(item).cli).toBe(false);
  }
  const old=grants.pin(tool,'cli');
  grants.grant(replacement,'mcp',true);
  expect(old()).toBe(false);
  expect(grants.state(tool).mcp).toBe(false);
  expect(grants.state({...replacement,enabled:false}).mcp).toBe(false);
  expect(()=>grants.grant({...tool,enabled:false},'cli',true)).toThrow();
});

it('keeps local executable bindings isolated from external grants across restarts',()=>{
  const stdio={...tool,id:'demo.process',extension:{runtime:runtimes.stdio,ai:false,ui:true}};
  const path=join(folder,'fixture.exe');
  writeFileSync(path,'never executed');
  grants.bind(stdio,fingerprint(path));
  grants.grant(tool,'cli',true);
  const loaded=new ExtensionGrants(folder);
  expect(loaded.state(stdio)).toMatchObject({program:'fixture.exe',ai:false,mcp:false,cli:false});
  expect(loaded.executable(stdio)).toBe(fingerprint(path).path);
  expect(loaded.state(tool).cli).toBe(true);
});

it('rejects damaged, legacy and duplicate grants without overwriting their contents',()=>{
  const row={id:tool.id,key:identity(tool),channel:'ai'};
  for (const source of ['', '{', '[]', JSON.stringify([{id:tool.id,key:identity(tool),ai:true}]),
    JSON.stringify({version:1,grants:[row,row]}),
    JSON.stringify({version:1,grants:[{...row,channel:'other'}]}),
    JSON.stringify({version:1,grants:[{...row,cli:true}]}),
  ]) {
    writeFileSync(file,source);
    const damaged=new ExtensionGrants(folder);
    expect(()=>damaged.state(tool)).toThrow(/授权文件/);
    expect(()=>damaged.grant(tool,'mcp',true)).toThrow(/授权文件/);
    expect(readFileSync(file,'utf8')).toBe(source);
  }
  expect(()=>grants.grant(tool,'mcp',true)).toThrow(/已改变/);
});

it('restricts access IPC to the desktop, rechecks confirmation and checks Binlog dependencies',async()=>{
  const tools=new LocalToolStore(join(folder,'plugins'));
  const install=async (name:string)=>{
    const preview=await tools.preview('examples/optional/'+name+'.cbp');
    tools.install(preview.token);
    return preview.tool.id;
  };
  const jsonId=await install('json');
  const binlogId=await install('binlog');
  const handlers=new Map<string,(...args:unknown[])=>unknown>();
  const showMessageBox=vi.fn(async()=>({response:0}));
  vi.doMock('electron',()=>({
    app:{on:vi.fn()},dialog:{showMessageBox},ipcMain:{handle:(name:string,fn:(...args:unknown[])=>unknown)=>handlers.set(name,fn)},
  }));
  const {registerToolHandlers}=await import('../src/main/ipc/toolHandlers');
  const owner={isDestroyed:()=>false,webContents:{mainFrame:{}}} as unknown as BrowserWindow;
  const event={sender:owner.webContents,senderFrame:owner.webContents.mainFrame};
  const ipc=(name:string,...args:unknown[])=>handlers.get(name)!(event,...args);
  const state=(id:string)=>ipc('extensions:access',id);
  const set=(id:string,channel:PluginChannel,enabled=true)=>ipc('extensions:setAccess',id,channel,enabled);
  vi.useFakeTimers({toFake:['setInterval']});
  try {
    const {PluginHost}=await import('../src/main/plugins/pluginHost');
    const plugins=new PluginHost(),revoked=vi.fn();
    plugins.subscribeFileRevocation(revoked);
    registerToolHandlers(()=>owner,folder,{plugins,requireIdle:vi.fn()} as unknown as ConnectionRegistry,'light',testCrypto(folder));
    expect(handlers.has('extensions:ai')).toBe(false);
    expect(()=>handlers.get('extensions:setAccess')!({...event,senderFrame:{}},jsonId,'mcp',true)).toThrow(/权限/);
    await set(jsonId,'mcp');
    expect(state(jsonId)).toMatchObject({mcp:false,cli:false});
    showMessageBox.mockResolvedValue({response:1});
    await set(jsonId,'cli');
    expect(state(jsonId)).toMatchObject({mcp:false,cli:true});
    showMessageBox.mockImplementationOnce(async()=>{
      ipc('tools:setEnabled',jsonId,false);
      ipc('tools:setEnabled',jsonId,true);
      return {response:1};
    });
    await expect(set(jsonId,'mcp')).rejects.toThrow(/取消/);
    expect(revoked.mock.calls).toEqual([[jsonId]]);
    expect(state(jsonId)).toMatchObject({mcp:false,cli:false});
    await expect(set(binlogId,'cli')).rejects.toThrow(/MySQL/);
    const mysqlId=await install('mysql');
    await set(binlogId,'mcp');
    expect(showMessageBox).toHaveBeenLastCalledWith(owner,expect.objectContaining({detail:expect.stringContaining('Binlog')}));
    expect(state(binlogId)).toMatchObject({mcp:true,cli:false});
    await expect(ipc('extensions:panel',binlogId)).rejects.toThrow(/扩展/);
    ipc('tools:setEnabled',mysqlId,false);
    await set(binlogId,'mcp',false);
    expect(state(binlogId)).toMatchObject({mcp:false});
  } finally {
    vi.useRealTimers();
    vi.doUnmock('electron');
  }
});

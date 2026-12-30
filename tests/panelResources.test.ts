import {readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {it,expect} from 'vitest';
import type {Session,BrowserWindow,WebContents} from 'electron';
import {PanelFullscreen} from '../src/main/plugins/panelFullscreen';
import {testCrypto} from './fixtures/testCrypto';
import {AppStore} from '../src/main/storage/appStore';
import {PanelAssets} from '../src/main/plugins/panelAssets';
import {buildToolPackage} from '../src/main/tools/buildPackage';
import {parseCbpBytes} from '../src/main/tools/localToolPackage';
import {LocalToolStore,parsePublishManifest} from '../src/main/tools/localTools';
import {localizedTool} from '../src/shared/plugins/localization';
import {fixturePackage} from './fixtures/toolPackage';

const base=JSON.parse(readFileSync('examples/sdk/workspace/manifest.json','utf8'));
const code=Buffer.from('export function run(){return {type:"text",text:"ok"}}');
const panel=Buffer.from('<main>hello</main>');
const translations={en:{name:'Notes',description:'Short notes',views:{count:'Characters',lines:'Lines'}}};
const spec={...base,localizations:translations,assets:['assets/chunk-A.js','assets/img/logo.png']};
const chunk=Buffer.from('export const label="demo"');
const logo=Buffer.alloc(270000,1);
const assets=new Map([['assets/chunk-A.js',chunk],['assets/img/logo.png',logo]]);
const pack=(data:object)=>fixturePackage({...base,...data},code,undefined,{'panel.html':panel});
const bytes=(data:unknown)=>Buffer.from(JSON.stringify(data));

it('persists a selected locale and leaves the stored settings intact after an invalid change',()=>{
  const dir=mkdtempSync(join(tmpdir(),'cb-panel-locale-'));
  try{
    const open=()=>new AppStore(dir,testCrypto(dir));
    const store=open();
    store.saveSettings({pluginLocale:'zh-Hant-TW'});
    expect(open().getSettings().pluginLocale).toBe('zh-Hant-TW');
    const disk=()=>readFileSync(join(dir,'nexusdb-store.json'));
    const before=disk();
    for(const value of ['en_US','zh-cn','en\n','',null,undefined,2]){
      expect(()=>store.saveSettings({pluginLocale:value as string})).toThrow();
      expect(disk()).toEqual(before);
    }
  }finally{rmSync(dir,{recursive:true,force:true});}
});

it('checks native sender, visibility, current grant and focus independently of the guest',()=>{
  const events=new Map<string,()=>void>();
  let focused=true,visible=true,granted=false,allowed=false,escaped=0;
  const host={isFocused:()=>focused,isFullScreen:()=>false};
  const contents={isFocused:()=>true,isDestroyed:()=>false,
    on:(type:string,fn:()=>void)=>events.set(type,fn),send:()=>{escaped++;}};
  let ask!:(sender:unknown,permission:string,reply:(ok:boolean)=>void)=>void;
  const session={setPermissionRequestHandler:(fn:typeof ask)=>{ask=fn;},setPermissionCheckHandler:()=>{}};
  new PanelFullscreen(host as BrowserWindow,contents as unknown as WebContents,undefined,
    session as unknown as Session,()=>granted,()=>visible);
  const request=(sender:object,permission='fullscreen')=>{
    ask(sender,permission,ok=>{allowed=ok;});
    return allowed;
  };
  expect(request(contents)).toBe(false);
  granted=true;
  expect(request({})).toBe(false);
  expect(request(contents,'media')).toBe(false);
  expect(request(contents)).toBe(true);
  visible=false;
  expect(request(contents)).toBe(false);
  visible=true;
  focused=false;
  expect(request(contents)).toBe(false);
  events.get('enter-html-full-screen')!();
  expect(escaped).toBe(1);
});

it('serves only declared GET requests for this session until disposal',async()=>{
  const depot=new PanelAssets(assets);
  let handler!:(request:Request)=>Response;
  let removed='';
  const session={protocol:{
    handle:(scheme:string,fn:typeof handler)=>{expect(scheme).toBe('cb-asset');handler=fn;},
    unhandle:(scheme:string)=>{removed=scheme;},
  }} as unknown as Session;
  depot.install(session);
  const path='assets/chunk-A.js',url=depot.base+path;
  const response=handler(new Request(url));
  expect(await response.text()).toBe(chunk.toString());
  expect(response.headers.get('Content-Type')).toBe('text/javascript');
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
  for(const other of [new PanelAssets(assets).base+path,url+'?v=1',url+'#id',depot.base+'panel.html',depot.base+'assets/%2Fchunk-A.js']){
    expect(handler(new Request(other)).status).toBe(404);
  }
  expect(handler(new Request(url,{method:'POST'})).status).toBe(404);
  const result=depot.read(path);
  result.bytes.fill(0);
  expect(depot.read(path).bytes[0]).toBe(chunk[0]);
  depot.dispose(session);
  expect(removed).toBe('cb-asset');
  expect(handler(new Request(url)).status).toBe(404);
  expect(()=>depot.read(path)).toThrow();
});

it('round trips exact declared assets, verifies their package and preserves raw labels through a language switch',async()=>{
  const archive=buildToolPackage(bytes(spec),code,panel,undefined,assets);
  const pkg=parseCbpBytes(archive);
  expect(pkg.assets.get('assets/chunk-A.js')?.equals(chunk)).toBe(true);
  expect(pkg.assets.get('assets/img/logo.png')?.equals(logo)).toBe(true);
  const dir=mkdtempSync(join(tmpdir(),'cb-panel-res-'));
  try{
    const path=join(dir,'demo.cbp');
    writeFileSync(path,archive);
    const db=new LocalToolStore(dir);
    const preview=await db.preview(path);
    await db.install(preview.token);
    const store=new LocalToolStore(dir);
    const [tool]=store.list();
    const shown=localizedTool(tool,'en');
    expect(shown).toMatchObject({name:'Notes',description:'Short notes'});
    const runtime=shown.extension!.runtime;
    if(runtime.type!=='quickjs')throw Error('expected script');
    expect(runtime.views?.map(v=>v.label)).toEqual(['Characters','Lines']);
    expect(localizedTool(tool,'zh-CN').name).toBe(base.name);
    expect(tool.name).toBe(base.name);
    expect(store.extensionFiles(tool).assets.get('assets/chunk-A.js')?.equals(chunk)).toBe(true);
    const changed=Buffer.from(archive);
    const offset=changed.indexOf(chunk);
    expect(offset).toBeGreaterThan(0);
    changed[offset]^=1;
    expect(()=>parseCbpBytes(changed)).toThrow();
  }finally{rmSync(dir,{recursive:true,force:true});}
});

it('matches translations against real IDs and never translates behavior, credentials or permissions',()=>{
  const connector=JSON.parse(readFileSync('examples/sdk/filesystem/manifest.json','utf8'));
  const profile=connector.extension.runtime.profile;
  profile.fields=[{key:'tenant',type:'text',label:'工作区',default:'demo'},
    {key:'mode',type:'select',label:'模式',options:[{label:'自动',value:'auto'},{label:'本机',value:'local'}]}];
  profile.actions=[{id:'refresh',label:'刷新',writes:['tenant']}];
  const en={name:'File service',fields:{tenant:{label:'Workspace',placeholder:'Enter name',description:'Workspace name'},
    mode:{label:'Mode',options:{auto:'Automatic'}}},actions:{refresh:'Refresh'},filesystems:{work:'Files'}};
  const parse=(value:unknown)=>parsePublishManifest({...connector,localizations:{en:value}},code,undefined,'a'.repeat(64));
  const tool=parse(en),translated=localizedTool(tool,'en');
  expect(translated.connector?.profile).toMatchObject({
    fields:[{key:'tenant',label:'Workspace',type:'text',default:'demo',description:'Workspace name',placeholder:'Enter name'},
      {key:'mode',label:'Mode',options:[{value:'auto',label:'Automatic'},{value:'local',label:'本机'}]}],
    actions:[{id:'refresh',label:'Refresh',writes:['tenant']}],
  });
  expect(translated.connector?.profile.filesystems?.[0]).toMatchObject({id:'work',label:'Files',rootUri:'box://work/'});
  for(const bad of [{fields:{tenant:{default:'secret'}}},{actions:{unknown:'oops'}},{fields:{tenant:{required:false}}},
    {fields:{mode:{options:{bad:'invalid'}}}},{filesystems:{unknown:'bad'}},{fields:{tenant:{options:{x:'z'}}}}]){
    expect(()=>parse(bad)).toThrow();
  }
  expect(tool.connector?.profile.fields?.[0].label).toBe('工作区');
});

it('rejects unsupported locales, mislabeled contributions, hidden text and authority fields',()=>{
  for(const localizations of [{},null,[],{en:{}},{'en-us':{name:'English'}},{'en_US':{name:'English'}},
    {en:{name:'\u202eFake'}},{en:{views:{missing:'Missing'}}},{en:{views:{count:'Same',lines:'Same'}}},
    {en:{bindings:{target:'Wrong'}}},{en:{name:'a'.repeat(65)}},{en:{permissions:[]}},
    {en:{views:{count:'\n'}}},{en:{assets:['file']}}]){
    expect(()=>{
      const pkg=parseCbpBytes(pack({localizations}));
      parsePublishManifest(pkg.manifest,pkg.code,pkg.panel,pkg.archiveHash);
    }).toThrow();
  }
});

it('rejects undeclared files, path aliases, duplicate assets and missing payloads',()=>{
  const withAsset=(name:string,list?:unknown,body=chunk)=>fixturePackage({...base,...(list!==undefined&&{assets:list})},
    code,undefined,{'panel.html':panel,[name]:body});
  for(const path of ['assets/../main.js','assets//icon.png','assets/%2e/foo.js','assets/.dot.js','assets\\s.css',
    'assets/CON.png','assets/aux/thing.js','assets/view.html','assets/app.js?secret','assets/icon.svg#icon',
    'assets/test.exe','/assets/icon.png','file:///bad.css','assets/a/b/c/d/e/f/g/h/i/test.txt']){
    expect(()=>parseCbpBytes(withAsset(path,[path])),path).toThrow();
  }
  const file='assets/a.js';
  for(const list of [undefined,[],[file,file],[file,'assets/a.css'],['assets/A.js'],null,{}])
    expect(()=>parseCbpBytes(withAsset(file,list))).toThrow();
  expect(()=>parseCbpBytes(withAsset(file,[file],Buffer.from([0xff])))).toThrow();
  expect(()=>parseCbpBytes(withAsset(file,[file],Buffer.alloc(0)))).toThrow();
  expect(()=>parseCbpBytes(withAsset('assets/a.png',['assets/a.png'],Buffer.alloc(1048577)))).toThrow();
  expect(()=>parseCbpBytes(pack({assets:[file]}))).toThrow();
  expect(()=>buildToolPackage(bytes(spec),code,panel,undefined,new Map([...assets,['assets/extra.css',chunk]]))).toThrow();
  expect(()=>parseCbpBytes(fixturePackage({...base,extension:{...base.extension,ui:false},assets:[file]},
    code,undefined,{[file]:chunk}))).toThrow();
});

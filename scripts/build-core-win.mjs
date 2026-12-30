import {build as bundle} from 'esbuild';
import {build as vite} from 'vite';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, writeFileSync, statSync, copyFileSync, renameSync,
  readdirSync, mkdtempSync, rmSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join,resolve,dirname,relative,basename} from 'node:path';
import {guestNotices} from './guest-notices.mjs';

if(process.platform!=='win32'||process.arch!=='x64') throw Error('Windows x64 build machine required');
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
process.chdir(root);
const version=JSON.parse(readFileSync('package.json','utf8')).version;
const out=join(root,'release/core-win');
const vendor=join(out,'vendor');
const native=join(root,'desktop/windows');
const studio=join(root,'plugins/workbenches/data');
const icon=join(root,'assets/brand/ConnBase.ico');
const exe='ConnBase-Core-'+version+'-win-x64.exe';
const coreOnly=process.argv.includes('--core-only');
const stageOnly=process.argv.includes('--stage-only');
const digest=file=>createHash('sha256').update(readFileSync(file)).digest('hex');
const run=(cmd,args,cwd=root)=>execFileSync(cmd,args,{cwd,windowsHide:true,stdio:'inherit'});
mkdirSync(vendor,{recursive:true});
const stage=mkdtempSync(join(out,'build-'));
const install=join(stage,'core');
const overlay=join(stage,'data');
const loader='1.0.4443.33';
const node='v22.24.0';
function fetchPin(name,url,expected) {
  const dest=join(vendor,name);
  if(!existsSync(dest)){
    const temp=join(stage,name);
    run('curl.exe',['--proto','=https','--fail','--show-error','--silent','--location','--retry','3','--output',temp,url]);
    if(digest(temp)!==expected) throw Error('Invalid download '+name);
    renameSync(temp,dest);
  }
  if(digest(dest)!==expected) throw Error('Invalid cached artifact '+name);
  return dest;
}
function nativeBuild(hash,workbenchVersion) {
  const wv=join(stage,'sdk');
  mkdirSync(wv);
  const kit=fetchPin('view.nupkg','https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/'+loader+'/microsoft.web.webview2.'+loader+'.nupkg',
    'a570cb0767db31c525040c4f889aa32cedbd71ff92d5fc2e0e98b85f9530d44b');
  run('tar.exe',['-xf',kit,'-C',wv]);
  const runtime=fetchPin('node.exe','https://nodejs.org/dist/'+node+'/win-x64/node.exe',
    'f691be7921d1e32d13307f3ed4ef16958d2ea36b69586c5a51043cbd220ca825');
  const license=fetchPin('NODE-LICENSE.txt','https://raw.githubusercontent.com/nodejs/node/'+node+'/LICENSE',
    'c738ae413cf561f174e34f6961f8ca458aae2369a73640dda6234c629b98bcc4');
  run(process.execPath,['scripts/build-notices.mjs','--windows-core']);
  for(const file of [runtime,license,join(root,'LICENSE'),join(out,'THIRD-PARTY-NOTICES.txt'),join(wv,'runtimes/win-x64/native/WebView2Loader.dll'),
    ...['Core','WinForms'].map(x=>join(wv,'lib/net462/Microsoft.Web.WebView2.'+x+'.dll'))])
    copyFileSync(file,join(install,basename(file)));
  for(const file of ['LICENSE.txt','NOTICE.txt'])copyFileSync(join(wv,file),join(install,'WebView2-'+file));
  const generated=join(stage,'Build.cs');
  writeFileSync(generated,'namespace ConnBase { internal static class Build { internal const string Workbench="'+hash+
    '"; internal const string WorkbenchVersion="'+workbenchVersion+'"; }}');
  run(join(process.env.WINDIR,'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),[
    '/nologo','/target:winexe','/platform:x64','/codepage:65001','/optimize+','/win32icon:'+icon,
    '/win32manifest:'+join(native,'ConnBase.manifest'),'/out:'+join(install,'ConnBase.exe'),
    ...['System','System.Core','System.Windows.Forms','System.Drawing','System.Security','System.Web.Extensions',
      'System.IO.Compression','Microsoft.Web.WebView2.Core','Microsoft.Web.WebView2.WinForms'].map(x=>'/r:'+x+'.dll'),
    ...['Host.cs','Dialogs.cs','Workbench.cs'].map(x=>join(native,x)),generated
  ],install);
}
const forbidden=path=>/(^|\/)(plugins\/workbenches|plugins\/connectors|plugins\/tools|electron)(\/|$)/.test(path.replaceAll('\\','/'));
async function buildVariant(dest,data) {
  mkdirSync(dest,{recursive:true});
  const ui=join(dest,'ui');
  const alias={'@host':root,'@studio':join(studio,'src'),'@workbench':data?join(studio,'src'):join(native,'empty')};
  const base={bundle:true,minify:true,logLevel:'warning',metafile:true,loader:{'.css':'text'}};
  const result=await bundle({...base,platform:'node',target:'node22',format:'cjs',alias:{...alias,electron:join(native,'platform.mjs')},
    define:{__VERSION__:JSON.stringify(version),__CONNBASE_UPDATE_ORIGIN__:JSON.stringify(process.env.CONNBASE_UPDATE_ORIGIN||''),
      __CONNBASE_DIAGNOSTICS_ORIGIN__:JSON.stringify(process.env.CONNBASE_DIAGNOSTICS_ORIGIN||'')},
    entryPoints:{main:'src/main/index.ts',sandbox:'src/main/plugins/sandbox.ts',cli:'src/cli/index.ts'},
    outdir:dest,outExtension:{'.js':'.cjs'}});
  const inputs=Object.keys(result.metafile.inputs);
  process.env.CONNBASE_CORE_ONLY=data?'0':'1';
  await vite({logLevel:'error',build:{outDir:ui,emptyOutDir:true},plugins:[{
    name:'audit-desktop-files',generateBundle(){inputs.push(...this.getModuleIds())}
  }]});
  for(const [name,entry] of [['bridge','preload'],['panel','plugins/panelPreload'],['consent','plugins/linkConsentPreload']]){
    const script=await bundle({...base,platform:'browser',target:'chrome110',format:'iife',
      alias:{...alias,electron:join(native,'bridge.mjs')},
      define:{'process.isMainFrame':'true',__MAIN__:String(name==='bridge'),__DATA__:String(data)},
      entryPoints:['src/main/'+entry+'.ts'],outfile:join(ui,name+'.js')});
    inputs.push(...Object.keys(script.metafile.inputs));
    if(name!=='bridge')writeFileSync(join(ui,name+'.html'),'<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8">'+
      '<style>body{margin:0}iframe{width:100vw;height:100vh;border:0;display:block}</style>'+
      '<script src="./'+name+'.js"></script></head><body></body></html>');
  }
  const html=join(ui,'index.html');
  writeFileSync(html,readFileSync(html,'utf8').replace("script-src 'self' 'unsafe-inline'","script-src 'self'")
    .replace("connect-src 'self' http://localhost:* ws://localhost:*;","connect-src 'self'; object-src 'none'; frame-src 'none'; base-uri 'none';")
    .replace('<title>','<script src="./bridge.js"></script><title>'));
  if(!data) {
    const bad=inputs.filter(forbidden);
    if(bad.length)throw Error('Core unexpectedly includes plugin code: '+bad.slice(0,5).join(', '));
    writeFileSync(join(out,'core-inputs.json'),JSON.stringify(inputs.map(p=>relative(root,p).replaceAll('\\','/')).sort(),null,2));
    await guestNotices(root,dest);
  }
}

function packageCore() {
  const prefix=join(process.env.LOCALAPPDATA,'electron-builder/Cache/nsis-3.0.4.1');
  const compiler=process.env.MAKENSIS || (existsSync(prefix) ? readdirSync(prefix).map(p=>join(prefix,p,'makensis.exe')).find(existsSync) : null) || 'makensis.exe';
  const files=readdirSync(install,{recursive:true}).filter(file=>statSync(join(install,file)).isFile());
  if(files.some(path=>/\.cb[wp]$|\.asar|\.map$|electron|^plugins[\\/]/i.test(path)))throw Error('Unexpected files in base image');
  const remove=files.map(file=>'Delete "$INSTDIR\\'+file+'"').join('\n');
  writeFileSync(join(stage,'files.nsh'),remove);
  run(compiler,['/V2','/INPUTCHARSET','UTF8','/DSTAGE='+stage,'/DOUTPUT='+join(stage,exe),
    '/DVERSION='+version,'/DICON='+icon,join(native,'installer.nsi')],stage);
  const size=statSync(join(stage,exe)).size;
  if(size>=50_000_000)throw Error('Windows installer must be under 50 MB. Got '+size+' bytes');
  console.log('Installer:',exe,size,'bytes');
}
function emit(file) {
  const path=join(out,file);
  renameSync(join(stage,file),path);
  writeFileSync(path+'.sha256',digest(path)+'  '+file+'\n');
}
let pack='',workbenchVersion='',hash='';
if(!coreOnly) {
  const manifest=JSON.parse(readFileSync(join(studio,'manifest.json'),'utf8'));
  if(manifest.id!=='workbenches.data'||manifest.kind!=='workbench'||manifest.schemaVersion!=='1.1'||
    manifest.preload!=='src/preload.ts'||manifest.connectionViews!=='src/connectionViews.ts'||
    manifest.backend!=='src/backend.ts'||manifest.views!=='src/views.ts'||!/^\d+\.\d+\.\d+$/.test(manifest.version))throw Error('Unsupported workbench manifest');
  workbenchVersion=manifest.version;
  pack='ConnBase-Data-'+workbenchVersion+'-for-'+version+'-win-x64.cbw';
  await buildVariant(overlay,true);
  copyFileSync(join(studio,'manifest.json'),join(overlay,'manifest.json'));
  // Fixed order and timestamps make a rebuild from the same sources installable with the same host.
  run('powershell.exe',['-NoProfile','-NonInteractive','-Command',
    "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; "+
    "$zip=[IO.Compression.ZipFile]::Open((Join-Path $PWD '../data.zip'),'Create'); try { "+
    "Get-ChildItem -File -Recurse | Sort-Object FullName | ForEach-Object { "+
    "$key=$_.FullName.Substring($PWD.Path.Length+1).Replace('\\','/'); "+
    "$entry=$zip.CreateEntry($key); "+
    "$entry.LastWriteTime=[DateTimeOffset]::Parse('2000-01-01T00:00:00+00:00'); $file=$_.OpenRead(); $dest=$entry.Open(); try { $file.CopyTo($dest) } finally { $file.Dispose(); $dest.Dispose() } } } finally { $zip.Dispose() }"],overlay);
  renameSync(join(stage,'data.zip'),join(stage,pack));
  hash=digest(join(stage,pack));
}
await buildVariant(install,false);
nativeBuild(hash,workbenchVersion);
if(!stageOnly) packageCore();
if(pack)emit(pack);
if(!stageOnly)emit(exe);
console.log('Local image:',install);
for(const temp of [overlay,join(stage,'sdk')]) if(existsSync(temp))rmSync(temp,{recursive:true});

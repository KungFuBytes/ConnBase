import {checkCatalog,publishCatalog,publisherKey,publisherSigner} from './publisherCli';
import {boundActions,checkActionInput,toolActions} from '../src/shared/utils/pluginActions';
import { constants } from 'node:fs';
import { copyFile, cp, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import {maxAssetBytes,maxPanelPackage,validAssetList} from '../src/shared/plugins/panelAssets';
import { createHash, createPrivateKey, sign } from 'node:crypto';
import { join } from 'node:path';
import { buildToolPackage } from '../src/main/tools/buildPackage';
import { MAX_DRIVER, packageEntry, parseCbpBytes, parseManifestBytes, readCbpBytes, requireValid, isRecord } from '../src/main/tools/localToolPackage';
import { requireAppVersion } from '../src/shared/utils/pluginCompatibility';
import { parsePublishManifest } from '../src/main/tools/localTools';
import { runScript } from '../src/main/plugins/scriptRunner';
import { checkViewInput,scriptInput } from '../src/main/plugins/scriptInput';
import { frame } from '../src/main/plugins/protocolFrame';
import {toolViews} from '../src/shared/types/localTools';

const templates = new Map([
  ['', 'text-stats'], ['--binlog', 'event-stats'], ['--wasm', 'uppercase'], ['--panel', 'word-panel'],
  ['--protocol', 'protocol'], ['--pipeline', 'pipeline'], ['--stdio', 'stdio'], ['--query-data', 'query-data'],
  ['--bound-tool', 'bound-tool'], ['--workbench','workbench'],
  ['--estimated-plan','estimated-plan'],
  ['--routine-info','routine-info'],
  ['--panel-state','panel-state'],
  ['--observe','observe'],
  ['--clipboard','clipboard'],
  ['--files','files'],
  ['--network','network'],
  ['--browser','browser'],
  ['--workspace','workspace'],
  ['--panel-resources','panel-resources'],
  ['--connection-draft','connection-draft'],
  ['--panel-ai','panel-ai'],
  ['--actions','actions'],
  ['--bound-actions','bound-actions'],
  ['--filesystem','filesystem'],
  ['--file-library','file-library'],
]);
const usage = `ConnBase SDK 1.3
  node cli.cjs init <目录> [--binlog|--wasm|--panel|--panel-state|--observe|--clipboard|--files|--network|--browser|--workspace|--panel-resources|--connection-draft|--panel-ai|--actions|--bound-actions|--filesystem|--file-library|--protocol|--pipeline|--stdio|--query-data|--bound-tool|--workbench|--estimated-plan|--routine-info]
  node cli.cjs publisher-key [新私钥文件.pem]
  node cli.cjs catalog-sign <审核计划.json> <输出.cbtrust>
  node cli.cjs catalog-check <文件.cbtrust>
  node cli.cjs check <目录或 .cbp>
  node cli.cjs pack <目录> <输出.cbp>
  node cli.cjs run <目录或 .cbp> [输入.json]`;

async function bounded(path:string, max=65536) {
  const stat=await lstat(path);
  requireValid(stat.isFile() && stat.size>0 && stat.size<=max,'文件缺失、为空、是链接或过大，请检查 '+path);
  return readFile(path);
}

async function declaredAssets(dir:string,paths:unknown){
  requireValid(validAssetList(paths),'assets 只接受规范的包内资源相对路径');
  const result=new Map<string,Buffer>();
  let total=0;
  for(const path of paths){
    let folder=dir;
    const parts=path.split('/');
    const file=parts.pop()!;
    for(const part of parts){
      requireValid((await readdir(folder)).includes(part),'资源目录名和大小写必须与声明一致');
      folder=join(folder,part);
      requireValid((await lstat(folder)).isDirectory(),'资源目录不能是链接');
    }
    requireValid((await readdir(folder)).includes(file),'资源文件名和大小写必须与声明一致');
    const content=await bounded(join(folder,file),maxAssetBytes);
    total+=content.length;
    requireValid(total<=maxPanelPackage,'面板资源过大');
    result.set(path,content);
  }
  return result;
}

async function build(dir:string) {
  requireValid((await lstat(dir)).isDirectory(),'请提供源文件目录');
  const manifest=await bounded(join(dir,'manifest.json'));
  const spec=parseManifestBytes(manifest);
  const entry=packageEntry(spec);
  const files=await readdir(dir);
  for (const file of ['index.mjs','index.wasm','driver.cjs']) {
    requireValid(!files.includes(file) || entry===file,'发现未声明的入口 '+file);
  }
  // Read only listed files inside real directories. No recursive packing or project-wide globbing.
  const code=entry && files.includes(entry) ? await bounded(join(dir,entry),entry === 'driver.cjs' ? MAX_DRIVER : undefined) : undefined;
  const panel=files.includes('panel.html') ? await bounded(join(dir,'panel.html')) : undefined;
  if (entry === 'driver.cjs') {
    const path = process.env.CONNBASE_SIGNING_KEY;
    requireValid(path && code, '连接器需提供 driver.cjs 和 CONNBASE_SIGNING_KEY 指定的签名密钥');
    const key = createPrivateKey(await bounded(path, 4096));
    requireValid(key.asymmetricKeyType === 'ed25519', '请使用 Ed25519 签名密钥');
    return buildToolPackage(manifest,code,panel,sums => sign(null,sums,key));
  }
  const assets=Object.hasOwn(spec,'assets')?await declaredAssets(dir,spec.assets):undefined;
  const signer=Object.hasOwn(spec,'publisher')?await publisherSigner(dir,spec):undefined;
  return buildToolPackage(manifest,code,panel,undefined,assets,signer);
}

async function main() {
  const [command,path,option,...rest]=process.argv.slice(2);
  if (command === '--help' || !command) {console.log(usage);return;}
  if(command==='publisher-key' && !option && !rest.length){console.log(JSON.stringify(await publisherKey(path)));return;}
  requireValid(path && !rest.length,usage);
  if(command==='catalog-sign' && option){console.log(JSON.stringify(await publishCatalog(path,option)));return;}
  if(command==='catalog-check' && !option){console.log(JSON.stringify((await checkCatalog(path)).data,null,2));return;}
  if (command==='init') {
    const name=templates.get(option ?? '');
    requireValid(name,usage);
    const template=join(__dirname,'templates',name);
    const files=await readdir(template);
    await mkdir(path);
    for (const file of ['manifest.json','index.mjs','index.wasm','panel.html','uppercase.wat','main.go','driver.cjs','demo.cjs']) {
      if (files.includes(file)) await copyFile(join(template,file),join(path,file),constants.COPYFILE_EXCL);
    }
    if(files.includes('assets'))await cp(join(template,'assets'),join(path,'assets'),{recursive:true,force:false,errorOnExist:true});
    console.log('已创建 '+path+'，发布前请修改清单中的 id、名称和描述。');
    return;
  }
  requireValid(command==='check' && !option || command==='run' ||
    command==='pack' && option?.toLowerCase().endsWith('.cbp'),usage);
  const archive=command!=='pack' && (await lstat(path)).isFile() ? await readCbpBytes(path) : await build(path);
  const {manifest,code,panel,archiveHash}=parseCbpBytes(archive);
  const tool=parsePublishManifest(manifest,code,panel,archiveHash);
  const runtime=tool.extension?.runtime.type;
  if (command==='run') {
    requireAppVersion(tool.minAppVersion);
    requireValid(runtime!=='pipeline','组合工具需在 ConnBase 桌面端安装同来源、指定版本的依赖后运行');
    requireValid(runtime!=='stdio','本地服务需在 ConnBase 桌面端绑定可信程序并确认后运行');
    requireValid(tool.script && code,'连接器与筛选器需在 ConnBase 桌面端使用');
    let input:unknown={text:''};
    if (option) {
      const fixture=await bounded(option,512*1024);
      try { input=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(fixture)); }
      catch { throw new Error('请检查输入文件，应为 UTF-8 JSON'); }
    }
    requireValid(isRecord(input),'输入必须为 JSON 对象');
    let data;
    if (Object.hasOwn(input,'action')) {
      requireValid(!boundActions(tool.extension).length,'连接动作需要桌面授权，离线试跑请用 text 传入模拟的 connections 请求');
      const selected=toolActions(tool.extension).find(item=>item.id===input.action);
      requireValid(selected && Object.hasOwn(input,'arguments') && Object.keys(input).length===2,
        '请提供已声明的 action 和 arguments，不能与其他输入混用');
      data={text:'',action:selected.id,arguments:checkActionInput(selected,input.arguments)};
    } else if (runtime==='protocol') {
      const {phase,text}=input;
      requireValid((phase==='encode' || phase==='decode') && typeof text==='string'
        && Object.keys(input).every(key=>key==='text' || key==='phase'),'协议试跑只接受 phase（encode 或 decode）和 text');
      if (phase==='decode') requireValid(/^(?:[0-9a-f]{2})+$/i.test(text),'decode 需要完整应答的十六进制字节串');
      data={text:phase==='decode' ? text.toLowerCase() : text,phase} as const;
    } else {
      requireValid(Object.keys(input).every(key=>key==='text' || key==='events' || key==='view'),'仅允许 text、events 和已声明的 view');
      data=scriptInput(tool.script,input.text === undefined ? '' : input.text,input.events);
      if(Object.hasOwn(input,'view')){
        const view=input.view;
        requireValid(isRecord(view) && Object.keys(view).length===2,'请核对视图参数');
        const selected=toolViews(tool.extension).find(v=>v.id===view.id && v.slot===view.slot);
        requireValid(selected,'找不到声明的视图');
        checkViewInput(selected,data.text);
        data={...data,view:{id:selected.id,slot:selected.slot}};
      }
    }
    const output=await runScript(join(__dirname,'sandbox.cjs'),runtime==='wasm' ? code : code.toString('utf8'),data);
    if (runtime==='protocol' && input.phase==='encode') frame(output);
    console.log(JSON.stringify(output,null,2));
    return;
  }
  if (command==='pack' && option) await writeFile(option,archive,{flag:'wx'});
  const sha256=createHash('sha256').update(archive).digest('hex');
  console.log(JSON.stringify({id:tool.id,version:tool.version,minAppVersion:tool.minAppVersion,profile:tool.script ?? (tool.connector?'connector':'binlog-filter'),
    runtime, targets:manifest.targets, permissions:manifest.permissions,
    publisher:tool.publisher,author:tool.publisher?tool.author:undefined,
    assets:tool.assets,locales:tool.localizations && Object.keys(tool.localizations),
    bindings:tool.extension && 'bindings' in tool.extension.runtime?tool.extension.runtime.bindings:undefined,
    views:tool.extension && 'views' in tool.extension.runtime?tool.extension.runtime.views:undefined,
    services:tool.extension && 'services' in tool.extension.runtime?tool.extension.runtime.services:undefined,
    toolActions:toolActions(tool.extension).length?toolActions(tool.extension):undefined,
    boundActions:boundActions(tool.extension).length?boundActions(tool.extension):undefined,
    driver:tool.connector?.driver, capabilities:tool.connector?.profile.capabilities,
    fields:tool.connector?.profile.fields?.map(({key,type,label})=>({key,type,label})),
    actions:tool.connector?.profile.actions,
    filesystems:tool.connector?.profile.filesystems,
    deviceModels:tool.extension?.runtime.type==='protocol' ? tool.extension.runtime.deviceModels : undefined,
    bytes:archive.byteLength,sha256},null,2));
}
main().catch((error: unknown)=>{
  console.error(error instanceof Error ? error.message : '操作失败');
  process.exitCode=1;
});

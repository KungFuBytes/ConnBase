import { guestNotices } from './guest-notices.mjs';
import { build } from 'esbuild';
import ts from 'typescript';
import { copyFile, mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../',import.meta.url));
const out=join(root,'dist-sdk');
await mkdir(out,{recursive:true});
for (const name of await readdir(out)) {
  if (/^PLUGIN_API_\d+_\d+\.md$/.test(name) && name !== 'PLUGIN_API_1_3.md') await unlink(join(out, name));
}
await guestNotices(root,out);
await build({
  absWorkingDir:root, entryPoints:{cli:'sdk/cli.ts',sandbox:'src/main/plugins/sandbox.ts'},
  bundle:true, platform:'node', target:'node22', format:'cjs', outdir:out, outExtension:{'.js':'.cjs'},
  external:['electron'], legalComments:'eof',
});

// The public helper modules have no driver implementations or external runtime dependencies.
const entries = { driver:'sdk/driver.ts', binlog:'sdk/binlog.ts' };
const helpers = await build({
  absWorkingDir:root, entryPoints:entries, bundle:true, platform:'node', target:'node22',
  format:'cjs', outdir:out, metafile:true, write:false,
});
function publicSource(path) {
  return /^(?:sdk\/(?:driver|adapter|readOnlySql|binlog)|src\/shared\/(?:types\/(?:connection|database|nosql|ssh)|utils\/(?:sqlUtils|formatters|redisTree)))$/.test(path);
}
for (const input of Object.keys(helpers.metafile.inputs)) {
  if (!publicSource(input.replace(/\.ts$/, ''))) throw new Error('SDK 引用了未公开的依赖 '+input);
}
const program = ts.createProgram(Object.values(entries).map(file=>join(root,file)), {
  rootDir:root, outDir:out, declaration:true, emitDeclarationOnly:true, strict:true,
  module:ts.ModuleKind.ESNext, moduleResolution:ts.ModuleResolutionKind.Bundler,
  target:ts.ScriptTarget.ES2022, types:['node'], esModuleInterop:true, skipLibCheck:true,
});
const declarations = new Map();
const result = program.emit(undefined,(file,source)=>{
  const path = relative(out,file).split(sep).join('/');
  if (!publicSource(path.replace(/\.d\.ts$/,''))) throw new Error('SDK 输出了未公开的声明 '+path);
  const target = path.replace(/^(sdk|src)\//,'');
  declarations.set(join(out,target), source.replaceAll('../src/shared/', './shared/')
    .replaceAll('../../../sdk/index', '../../index'));
});
const diagnostics = [...ts.getPreEmitDiagnostics(program), ...result.diagnostics];
if (result.emitSkipped || diagnostics.length) {
  throw new Error(ts.formatDiagnostics(diagnostics, {
    getCanonicalFileName:file=>file, getCurrentDirectory:()=>root, getNewLine:()=>'\n',
  }));
}
for (const [path,source] of declarations) {
  await mkdir(dirname(path),{recursive:true});
  await writeFile(path,source);
}
for (const file of helpers.outputFiles) await writeFile(file.path,file.contents);
const sources={
  'event-stats':['index.mjs'], 'text-stats':['index.mjs'], 'query-data':['index.mjs'],
  'bound-tool':['index.mjs'],workbench:['index.mjs'],
  'estimated-plan':['index.mjs'],
  'routine-info':['index.mjs'],
  uppercase:['index.wasm','uppercase.wat'], 'word-panel':['index.mjs','panel.html'],
  'panel-state':['index.mjs','panel.html'],
  observe:['index.mjs','panel.html'],
  clipboard:['index.mjs','panel.html'],
  files:['index.mjs','panel.html'],
  network:['index.mjs','panel.html'],
  browser:['index.mjs','panel.html'],
  workspace:['index.mjs','panel.html'],
  'panel-resources':['index.mjs','panel.html','assets/chart.svg','assets/chart.css','assets/labels.json','assets/lengths.js','assets/render.mjs'],
  'connection-draft':['index.mjs','panel.html'],
  'panel-ai':['index.mjs','panel.html'],
  actions:['index.mjs'],
  'bound-actions':['index.mjs'],
  filesystem:['driver.cjs','demo.cjs'],
  'file-library':['driver.cjs'],
  protocol:['index.mjs'], pipeline:[], stdio:['main.go'],
};
for (const [name,files] of Object.entries(sources)) {
  const template=join(out,'templates',name);
  await mkdir(template,{recursive:true});
  for(const file of ['manifest.json',...files]){
    const dest=join(template,file);
    await mkdir(dirname(dest),{recursive:true});
    await copyFile(join(root,'examples/sdk',name,file),dest);
  }
}
for (const file of ['manifest.schema.json','index.d.ts']) {
  await copyFile(join(root,'sdk',file),join(out,file));
}
// The standalone SDK contains templates and declarations. Desktop-only guide titles stay as plain text.
for (const [folder,file] of [['sdk','MANIFEST.md'],['sdk','README.md'],['docs','PLUGIN_API_1_3.md'],['docs','独立插件开发.md'],['docs','MCP客户端.md']]) {
  const source=await readFile(join(root,folder,file),'utf8');
  const text=source.replaceAll('](../examples/sdk/','](templates/').replaceAll('](../sdk/','](')
    .replaceAll('](../docs/','](').replaceAll('](adapter.ts)','](adapter.d.ts)').replaceAll('[adapter.ts]','[adapter.d.ts]')
    .replace(/\[([^\]]+)\]\((?:ConnBase-使用指南|插件数据快照|跨库传输|独立只读工作台|本地安全|共享跳板机)\.md(?:#[^)]*)?\)/g,'$1');
  await writeFile(join(out,file),text);
}
await writeFile(join(out,'package.json'), JSON.stringify({
  name:'@connbase/sdk',version:'1.3.0',private:true,types:'./index.d.ts',engines:{node:'>=22.12.0'},
},null,2)+'\n');
console.log('SDK 1.3 → dist-sdk');

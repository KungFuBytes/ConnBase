// Bundle the real React controls and standalone CSS into an offline handbook.
import { build } from 'esbuild';
import { writeFile } from 'node:fs/promises';

const { outputFiles } = await build({
  entryPoints: ['design-system/catalog.tsx'],
  outdir:'dist-design', write:false, bundle:true, minify:true,
  platform:'browser', format:'iife', target:'es2022', jsx:'automatic',
  define: {'process.env.NODE_ENV':'"production"'},
});
const asset = ext => outputFiles.find(f=>f.path.endsWith(ext)).text;
const html = `<!doctype html>
<html lang="zh-CN" data-cb-theme="light">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:">
<title>ConnBase Design System · 组件手册</title>
<style>${asset('.css')}</style></head>
<body><div id="root"></div><script>${asset('.js').replace(/<\/script/gi,'<\\/script')}</script></body></html>`;
await writeFile('docs/ConnBase-Design-System.html', html);
console.log('Updated docs/ConnBase-Design-System.html');

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { readPluginLock } from './fetch-plugins.mjs';

// The same literal list drives both the integrity manifest and electron-builder.
// Do not glob the build directory: local-only drivers must never be redistributed.
const root = fileURLToPath(new URL('../', import.meta.url));
const config = JSON.parse(readFileSync(join(root, 'electron-builder.json'), 'utf8'));
const files = config.win.extraResources.find(entry => entry.to === 'bundled-plugins')?.filter;
if (!Array.isArray(files) || !files.includes('sqlite.cbp') || !files.includes('json.cbp')) {
  throw new Error('Windows 安装包必须包含 SQLite 和 JSON 插件。');
}
const manifest = {};
const locked = new Map(readPluginLock().map(plugin => [plugin.file, plugin.sha256]));
for (const name of files) {
  if (!/^[a-z][a-z0-9-]*[.]cbp$/.test(name) || name === 'dameng.cbp' || Object.hasOwn(manifest, name)) {
    throw new Error('Windows 插件列表中有不允许分发的条目或重复文件。');
  }
  const source = join(root, 'examples', 'optional', name);
  if (!lstatSync(source).isFile()) throw new Error('缺少插件 ' + name);
  manifest[name] = createHash('sha256').update(readFileSync(source)).digest('hex');
  if (manifest[name] !== locked.get(name)) throw new Error('插件与锁定的发行包不一致：' + name);
}
writeFileSync(join(root, 'dist-electron', 'bundled-plugins.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log('Windows 预装插件清单已生成，共 ' + files.length + ' 个。');

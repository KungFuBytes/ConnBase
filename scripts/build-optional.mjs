// Only the release build invokes the signing CLI. The desktop never reads plugin sources.
import { signingKey } from './driver-signing.mjs';
import { buildTool } from '../plugins/tools/shared/build.mjs';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundleDriver } from '../plugins/connectors/build.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const packages = join(project, 'examples/optional');
const cli = join(project, 'dist-sdk/cli.cjs');
const flags = process.argv.slice(2);
if (flags[0] === '--') flags.shift();
if (flags.length && (flags.length !== 2 || flags[0] !== '--only' || !flags[1])) {
  throw new Error('用法：pnpm build:optional [--only mysql]');
}
const selected = flags[1];
const sources = new Map();
for (const group of ['connectors', 'tools']) {
  const root = join(project, 'plugins', group);
  for (const folder of readdirSync(root, { withFileTypes: true })) {
    if (!folder.isDirectory() || (selected && selected !== folder.name)) continue;
    const source = join(root, folder.name);
    if (!existsSync(join(source, 'manifest.json'))) continue;
    if (sources.has(folder.name)) throw new Error('插件包名重复：' + folder.name);
    sources.set(folder.name, {source, connector:group === 'connectors'});
  }
}
if (!sources.size) throw new Error('找不到指定的插件目录');

function signingEnv() {
  if (!existsSync(signingKey)) throw new Error('请先运行 pnpm setup:drivers 以初始化本机签名。');
  return { ...process.env, CONNBASE_SIGNING_KEY: signingKey };
}

mkdirSync(packages, { recursive: true });
for (const [name, {source, connector}] of sources) {
  const dir = mkdtempSync(join(tmpdir(), 'connbase-optional-'));
  try {
    const path = join(source, 'manifest.json');
    const manifest = JSON.parse(readFileSync(path, 'utf8'));
    if (manifest.kind !== (connector ? 'connector' : 'tool')) throw new Error('插件与目录类型不符：' + name);
    copyFileSync(path, join(dir, 'manifest.json'));
    const env = connector ? signingEnv() : process.env;
    if (connector) {
      writeFileSync(join(dir, 'driver.cjs'), await bundleDriver(source));
    } else {
      buildTool(dir, source, manifest);
    }
    const archive = join(dir, name + '.cbp');
    execFileSync(process.execPath, [cli, 'pack', dir, archive], {cwd: dir, windowsHide: true, env});
    copyFileSync(archive, join(packages, name + '.cbp'));
    console.log(manifest.id, '→', name + '.cbp');
  } finally {
    rmSync(dir, {force: true, recursive: true});
  }
}

import { lstatSync } from 'node:fs';
import { lstat, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isRecord, requireValid } from './localToolPackage';
import { LocalToolStore } from './localTools';

/** Seed a fresh profile only. Never restore removed packages or change existing grants. */
export async function installBundledPlugins(profile: string, index: string, resources: string) {
  let staging: string | undefined;
  try {
    // A missing path is distinct from a permission or I/O failure.
    for (const name of ['plugins', 'nexusdb-store.json', 'nexusdb-agent.json']) {
      if (lstatSync(join(profile, name), { throwIfNoEntry: false })) return;
    }

    // Only the index inside app.asar names trusted packages. Ignore extra files in resources.
    const files: unknown = JSON.parse(await readFile(index, 'utf8'));
    requireValid(isRecord(files) && Object.keys(files).length, '预装清单无效');
    staging = await mkdtemp(join(profile, '.plugins-'));
    const store = new LocalToolStore(staging);
    const ids = new Set<string>();
    for (const [name, hash] of Object.entries(files)) {
      requireValid(/^[a-z][a-z0-9-]*\.cbp$/.test(name) && typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash),
        '预装清单无效');
      const source = join(resources, name);
      requireValid((await lstat(source)).isFile(), '预装插件文件无效');
      const { token, tool } = await store.preview(source, hash);
      requireValid(!ids.has(tool.id), '预装插件标识重复');
      ids.add(tool.id);
      store.install(token);
    }
    // Commit all verified packages together so a failed launch can retry from scratch.
    await rename(staging, join(profile, 'plugins'));
  } catch {
    if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw new Error('预装插件校验或安装失败。请检查磁盘空间和配置目录写入权限后重启。若仍失败，请重新下载安装包并安装。');
  }
}

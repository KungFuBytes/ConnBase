import { randomUUID } from 'node:crypto';
import { lstatSync, renameSync } from 'node:fs';
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isRecord, requireValid } from './localToolPackage';
import { LocalToolStore, UnsupportedPluginIndex } from './localTools';

/** Seed a fresh profile only. Never restore removed packages or change existing grants. */
export async function installBundledPlugins(profile: string, index: string, resources: string) {
  // A missing path is distinct from a permission or I/O failure.
  for (const name of ['plugins', 'nexusdb-store.json', 'nexusdb-agent.json']) {
    if (lstatSync(join(profile, name), { throwIfNoEntry: false })) return;
  }
  await stageBundles(profile, index, resources, staging => renameSync(staging, join(profile, 'plugins')));
}

function unsupported(directory: string) {
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() ||
      !lstatSync(join(directory, 'plugins.json'), { throwIfNoEntry: false })?.isFile()) return false;
  try { new LocalToolStore(directory).list(); }
  catch (error) { return error instanceof UnsupportedPluginIndex; }
  return false;
}

/** Never convert an old index or copy grants. Only replace a rejected index with explicit consent. */
export async function recoverBundledPlugins(profile: string, index: string, resources: string,
  confirm: (backup: string) => Promise<boolean>, unlocked: () => boolean) {
  const plugins = join(profile, 'plugins');
  if (!unlocked() || !unsupported(plugins)) return;
  const backup = join(profile, 'plugins-backup-' + randomUUID());
  if (!await confirm(backup) || !unlocked()) return;
  await stageBundles(profile, index, resources, staging => {
    // No intervening IPC or lock event between validation and the directory swap.
    if (!unlocked() || !unsupported(plugins)) throw new Error('工作空间或插件状态已改变');
    renameSync(plugins, backup);
    try { renameSync(staging, plugins); }
    catch (error) {
      try { renameSync(backup, plugins); }
      catch { throw new BackupError('安装未完成，原插件目录已保留在 ' + backup + '。请退出客户端后检查并还原目录。'); }
      throw error;
    }
  });
}

class BackupError extends Error {}

async function stageBundles(profile: string, index: string, resources: string, commit: (staging: string) => void) {
  let staging: string | undefined;
  try {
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
    commit(staging);
  } catch (error) {
    if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {});
    if (error instanceof BackupError) throw error;
    throw new Error('预装插件校验或安装失败。请检查磁盘空间和配置目录写入权限后重启。若仍失败，请重新下载安装包并安装。');
  }
}

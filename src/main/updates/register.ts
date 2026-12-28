import { app, dialog, shell } from 'electron';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { version } from '../../../package.json';
import type { UpdateTarget } from '../../shared/types/updates';
import type { WorkspaceAccess } from '../security/access';
import { UpdateSource } from './source';
import { UpdateService } from './service';
declare const __CONNBASE_UPDATE_ORIGIN__: string;

function detectTarget(): UpdateTarget | undefined {
  const { arch, platform } = process;
  if (arch !== 'x64' && arch !== 'arm64') return;
  if (platform === 'win32') return { platform, arch, variant: process.env.PORTABLE_EXECUTABLE_FILE ? 'portable' : 'setup' };
  if (platform === 'darwin') return { platform, arch, variant: 'dmg' };
  if (platform === 'linux') {
    const variant = process.env.APPIMAGE ? 'AppImage' : existsSync('/etc/debian_version') ? 'deb' : 'rpm';
    return { platform, arch, variant };
  }
}

export function registerUpdates(access: WorkspaceAccess, profile: string) {
  const source = new UpdateSource(__CONNBASE_UPDATE_ORIGIN__);
  const service = new UpdateService(profile, version, detectTarget(), app.isPackaged, source, state => {
    const owner = access.window();
    if (access.ready && owner && !owner.isDestroyed()) owner.webContents.send('updates:changed', state);
  });
  let started = false;
  access.handle('updates:state', () => {
    if (!started) {
      started = true;
      void service.start().catch(() => {});
    }
    return service.snapshot();
  });
  access.handle('updates:configure', (_, input) => service.configure(input));
  access.handle('updates:check', () => service.check());
  access.handle('updates:download', () => service.download());
  access.handle('updates:cancel', () => service.cancel());
  access.handle('updates:install', async () => {
    const owner = access.window()!;
    const epoch = access.epoch;
    const state = service.snapshot();
    if (state.phase !== 'ready' || !state.release) throw new Error('请先完成下载');
    if (state.installable) {
      const choice = await dialog.showMessageBox(owner, {
        type: 'question', message: '现在退出并安装 ConnBase ' + state.release.version + '？',
        detail: '所有连接和正在执行的任务将关闭。请先保存编辑内容并确认事务已处理。',
        buttons: ['取消', '退出并安装'], defaultId: 0, cancelId: 0, noLink: true,
      });
      if (choice.response !== 1) return;
    }
    access.requireOpen(epoch);
    const exit = await service.install(async (file, release, installable) => {
      access.requireOpen(epoch);
      if (state.release?.version !== release.version) throw new Error('待安装版本已改变，请重新确认');
      if (!installable) { shell.showItemInFolder(file); return; }
      const child = spawn(file, [], { shell: false, detached: true, stdio: 'ignore', windowsHide: true });
      await once(child, 'spawn');
      child.unref();
    });
    if (exit) app.quit();
  });
}

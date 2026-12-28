import { dialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import type { ConnectionConfig } from '../../shared/types/connection';
import type { CryptoStore } from './cryptoStore';

export class WorkspaceAccess {
  private paused = true;
  private revision = 0;
  constructor(readonly vault: CryptoStore, readonly window: () => BrowserWindow | null) {}

  get ready() { return !this.paused && !this.vault.status().locked; }
  get epoch() { return this.revision; }

  pause() { this.paused = true; this.revision++; }
  resume() { this.paused = false; }

  requireOpen(revision = this.revision) {
    if (!this.ready || revision !== this.revision) throw new Error('工作空间已锁定或已切换，请解锁后重试。');
  }

  requireOwner(event: IpcMainInvokeEvent) {
    const owner = this.window();
    if (!owner || owner.isDestroyed() || event.sender !== owner.webContents ||
        event.senderFrame !== owner.webContents.mainFrame) throw new Error('此窗口无访问权限。');
  }

  handle: typeof ipcMain.handle = (channel, fn) => {
    ipcMain.handle(channel, async (event, ...args) => {
      this.requireOwner(event);
      const revision = this.epoch;
      this.requireOpen(revision);
      const value = await fn(event, ...args);
      this.requireOpen(revision);
      return value;
    });
  };

  async confirm(config: ConnectionConfig, production: boolean, test: boolean) {
    const epoch = this.epoch;
    this.requireOpen(epoch);
    if (!production || !this.vault.status().confirmProduction) return;
    const owner = this.window();
    if (!owner || owner.isDestroyed()) throw new Error('找不到主窗口。');
    const action = test ? '测试连接' : '连接';
    const { response } = await dialog.showMessageBox(owner, {
      type: 'warning', title: '确认生产环境操作',
      message: action + '到生产环境？',
      detail: [config.name, config.readOnly ? '只读模式' : '未启用只读模式'].join(' · '),
      buttons: ['取消', action], defaultId: 0, cancelId: 0, noLink: true,
    });
    this.requireOpen(epoch);
    if (response !== 1) throw new Error('已取消生产环境连接。');
  }
}

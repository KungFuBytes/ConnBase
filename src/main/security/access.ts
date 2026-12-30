import { dialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import type { ConnectionConfig } from '../../shared/types/connection';
import type { CryptoStore } from './cryptoStore';

export class WorkspaceAccess {
  private paused = true;
  private revision = 0;
  private controller=new AbortController();
  get session(){return this.controller.signal;}
  constructor(readonly vault: CryptoStore, readonly window: () => BrowserWindow | null) {}

  get ready() { return !this.paused && !this.vault.status().locked; }
  get epoch() { return this.revision; }

  pause() {
    this.paused=true;
    this.revision++;
    this.controller.abort();
    this.controller=new AbortController();
  }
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

  async confirm(config: ConnectionConfig, production: boolean, test: boolean, form?:{label:string;driver:string;danger:boolean}) {
    const epoch = this.epoch;
    this.requireOpen(epoch);
    if (!form?.danger && (!production || !this.vault.status().confirmProduction)) return;
    const owner = this.window();
    if (!owner || owner.isDestroyed()) throw new Error('找不到主窗口。');
    const action = form?'执行操作':test ? '测试连接' : '连接';
    const { response } = await dialog.showMessageBox(owner, {
      type: 'warning', title: production?'确认生产环境操作':'确认连接器操作',
      message: form?'允许连接器执行「'+form.label+'」？':action + '到生产环境？',
      detail: form?[form.driver,config.name,production?'生产环境':config.env,
        '将使用当前表单和已授权的连接凭据。'].join(' · '):
        [config.name, config.readOnly ? '只读模式' : '未启用只读模式'].join(' · '),
      buttons: ['取消', action], defaultId: 0, cancelId: 0, noLink: true,
    });
    this.requireOpen(epoch);
    if (response !== 1) throw new Error(form?'已取消连接器操作。':'已取消生产环境连接。');
  }
}

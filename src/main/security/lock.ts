import { ipcMain, powerMonitor } from 'electron';
import type { WorkspaceAccess } from './access';

interface Lifecycle {
  start(): Promise<void>;
  stop(): Promise<void>;
  reseal(): void;
  clearCredentials(): void;
}

/** Own the lock in the main process. A hidden button or a renderer overlay is not an access boundary. */
export function registerLock(access: WorkspaceAccess, runtime: Lifecycle) {
  const { vault, window } = access;
  let busy = false;
  let lastInput = Date.now();
  let draining: Promise<void> = Promise.resolve();

  const reload = () => {
    const owner = window();
    if (owner && !owner.isDestroyed()) owner.webContents.reloadIgnoringCache();
  };
  const suspend = () => {
    access.pause();
    draining = runtime.stop().catch(() => {
      // Keep the workspace closed. A later unlock must finish cleanup before restarting.
      return runtime.stop();
    });
    return draining;
  };
  function lock() {
    if (!vault.status().enabled) return;
    if (vault.status().locked) {
      // Invalidate an unlock that was still deriving the key when the OS locked.
      access.pause();
      return;
    }
    vault.lock();
    void suspend().catch(() => {});
    // Destroy the previous document, including any sensitive input drafts.
    setImmediate(reload);
  }
  const activity = () => { if (access.ready) lastInput = Date.now(); };
  const checkIdle = () => {
    const status = vault.status();
    if (access.ready && status.enabled && status.idleMinutes &&
        Date.now() - lastInput >= status.idleMinutes * 60000) lock();
  };
  setInterval(checkIdle, 5000).unref();
  powerMonitor.on('lock-screen', lock);
  powerMonitor.on('suspend', lock);
  powerMonitor.on('resume', checkIdle);

  function handle(channel: string, action: (...params: any[]) => unknown, exclusive = false) {
    ipcMain.handle(channel, async (event, ...args) => {
      access.requireOwner(event);
      if (!exclusive) return action(...args);
      if (busy) throw new Error('正在处理安全设置，请稍后重试。');
      busy = true;
      try { return await action(...args); }
      finally { busy = false; }
    });
  }
  handle('window:minimize', () => window()?.minimize());
  handle('window:maximizeToggle', () => {
    const win = window();
    if (win?.isMaximized()) win.unmaximize();
    else win?.maximize();
  });
  handle('window:close', () => window()?.close());
  handle('window:isMaximized', () => !!window()?.isMaximized());
  handle('security:status', () => vault.status());
  handle('security:lock', () => {
    access.requireOpen();
    if (!vault.status().enabled) throw new Error('请先设置主密码。');
    lock();
  });
  handle('security:unlock', async (password: string) => {
    const epoch = access.epoch;
    await draining;
    await vault.unlock(password);
    try {
      if (epoch !== access.epoch) throw new Error('工作空间已锁定。');
      await runtime.start();
      if (epoch !== access.epoch || vault.status().locked) throw new Error('工作空间已锁定。');
      access.resume();
      activity();
      setImmediate(reload);
      return vault.status();
    } catch {
      vault.lock();
      await suspend();
      throw new Error('无法解锁工作空间，请检查本机配置。原文件已保留。');
    }
  }, true);
  handle('security:configure', async (current, next, minutes, production) => {
    access.requireOpen();
    await vault.configure(current, next, minutes, production, () => runtime.reseal());
    activity();
    return vault.status();
  }, true);
  handle('security:clearCredentials', async (password: string) => {
    access.requireOpen();
    await vault.verify(password);
    access.requireOpen();
    await suspend();
    try {
      if (vault.status().locked) throw new Error('工作空间已锁定。');
      runtime.clearCredentials();
    } finally {
      if (!vault.status().locked) {
        await runtime.start();
        if (!vault.status().locked) access.resume();
      }
    }
    setImmediate(reload);
  }, true);
  return { lock, activity };
}

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dialog, ipcMain, powerMonitor, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { WorkspaceAccess } from '../src/main/security/access';
import type { CryptoStore } from '../src/main/security/cryptoStore';
import { registerLock } from '../src/main/security/lock';
import type { ConnectionConfig } from '../src/shared/types/connection';
import type { SecurityStatus } from '../src/shared/types/security';

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    ipcMain: { handle: vi.fn() },
    dialog: { showMessageBox: vi.fn() },
    powerMonitor: new EventEmitter(),
  };
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate'] });
});

afterEach(() => {
  powerMonitor.removeAllListeners();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.resetAllMocks();
});

// Freeze one operation at a known boundary without depending on wall-clock time.
function pause() {
  let signal!: () => void, resume!: () => void;
  const entered = new Promise<void>(resolve => { signal = resolve; });
  const release = new Promise<void>(resolve => { resume = resolve; });
  return { entered, resume, wait: async () => { signal(); await release; } };
}

function fixture(initial: Partial<SecurityStatus> = {}) {
  const status = { locked: false, enabled: true, idleMinutes: 5, confirmProduction: true, backend: 'test', ...initial };
  const verify = vi.fn(async (password: string) => {
    if (password !== 'correct') throw new Error('主密码验证失败。');
  });
  const vault = {
    status: () => ({ ...status }),
    lock: vi.fn(() => { status.locked = true; }),
    unlock: vi.fn(async (password: string) => {
      await verify(password);
      status.locked = false;
    }),
    verify,
    configure: vi.fn(async (current: string, _next: string | null, minutes: number, production: boolean, persist: () => void) => {
      await verify(current);
      persist();
      Object.assign(status, { idleMinutes: minutes, confirmProduction: production });
    }),
  };
  const runtime = {
    stop: vi.fn(async (): Promise<void> => {}),
    start: vi.fn(async (): Promise<void> => {}),
    reseal: vi.fn(), clearCredentials: vi.fn(),
  };
  const reload = vi.fn();
  const webContents = { mainFrame: {}, reloadIgnoringCache: reload };
  const owner = { webContents, isDestroyed: vi.fn(() => false), minimize: vi.fn() };
  const event = { sender: webContents, senderFrame: webContents.mainFrame } as unknown as IpcMainInvokeEvent;
  const access = new WorkspaceAccess(vault as unknown as CryptoStore, () => owner as unknown as BrowserWindow);
  const { activity } = registerLock(access, runtime);
  const list = vi.fn(async () => { return ['private']; });
  access.handle('conn:list', list);
  if (!status.locked) access.resume();

  const handlers = new Map(vi.mocked(ipcMain.handle).mock.calls);
  async function send(sender: IpcMainInvokeEvent, channel: string, ...args: unknown[]) {
    const handler = handlers.get(channel);
    if (!handler) throw new Error('未注册 IPC ' + channel);
    return handler(sender, ...args);
  }
  const invoke = (channel: string, ...args: unknown[]) => send(event, channel, ...args);
  return { access, event, owner, invoke, send, runtime, activity, list, reload, vault, status };
}

describe('工作空间权限', () => {
  it('仅允许现有主窗口的主框架访问业务、安全和窗口 IPC', async () => {
    const { send, event, owner, list } = fixture();
    for (const channel of ['conn:list', 'security:status', 'window:minimize']) {
      await expect(send({ ...event, sender: {} } as IpcMainInvokeEvent, channel)).rejects.toThrow(/权限/);
      await expect(send({ ...event, senderFrame: {} } as IpcMainInvokeEvent, channel)).rejects.toThrow(/权限/);
    }
    owner.isDestroyed.mockReturnValue(true);
    await expect(send(event, 'conn:list')).rejects.toThrow(/权限/);
    expect(list).not.toHaveBeenCalled();
    expect(owner.minimize).not.toHaveBeenCalled();
  });

  it('锁定时保留窗口和状态操作，拒绝业务请求、配置修改和清除', async () => {
    const { invoke, list, owner, vault, runtime } = fixture({ locked: true });
    await expect(invoke('security:status')).resolves.toMatchObject({ locked: true });
    await invoke('window:minimize');
    expect(owner.minimize).toHaveBeenCalledOnce();
    await expect(invoke('conn:list')).rejects.toThrow(/锁定/);
    await expect(invoke('security:configure', 'correct', null, 30, true)).rejects.toThrow(/锁定/);
    await expect(invoke('security:clearCredentials', 'correct')).rejects.toThrow(/锁定/);
    expect(list).not.toHaveBeenCalled();
    expect(vault.configure).not.toHaveBeenCalled();
    expect(runtime.clearCredentials).not.toHaveBeenCalled();
  });

  it('锁定前发起的异步业务即使在解锁后完成也不返回结果', async () => {
    const { invoke, list } = fixture();
    const gate = pause();
    list.mockImplementationOnce(async () => { await gate.wait(); return ['stale']; });
    const first = invoke('conn:list');
    await gate.entered;
    await invoke('security:lock');
    await invoke('security:unlock', 'correct');
    gate.resume();
    await expect(first).rejects.toThrow(/锁定|切换/);
    await expect(invoke('conn:list')).resolves.toEqual(['private']);
  });

  it('生产连接与测试默认取消，锁定后不接受迟到的确认', async () => {
    const { access, invoke, runtime } = fixture();
    const config = { name: '生产库', readOnly: true } as ConnectionConfig;
    const prompt = vi.mocked(dialog.showMessageBox);
    await access.confirm(config, false, false);
    expect(prompt).not.toHaveBeenCalled();
    prompt.mockResolvedValueOnce({ response: 0, checkboxChecked: false });
    await expect(access.confirm(config, true, true)).rejects.toThrow(/取消/);
    expect(prompt).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      buttons: ['取消', '测试连接'], defaultId: 0, cancelId: 0,
    }));
    prompt.mockResolvedValueOnce({ response: 1, checkboxChecked: false });
    await access.confirm(config, true, false);
    prompt.mockResolvedValueOnce({ response: 1, checkboxChecked: false });
    const confirming = access.confirm(config, true, false);
    powerMonitor.emit('lock-screen');
    await expect(confirming).rejects.toThrow(/锁定/);
    await invoke('security:unlock', 'correct');
    await invoke('security:configure', 'correct', null, 15, false);
    expect(runtime.reseal).toHaveBeenCalledOnce();
    await access.confirm(config, true, false);
    expect(prompt).toHaveBeenCalledTimes(3);
  });
});

describe('应用锁生命周期', () => {
  it('空闲时间从最近一次操作开始计算，锁定后停止运行并刷新窗口', async () => {
    const { activity, access, runtime, reload, invoke } = fixture();
    vi.advanceTimersByTime(295000);
    activity();
    vi.advanceTimersByTime(295000);
    expect(access.ready).toBe(true);
    vi.advanceTimersByTime(5000);
    expect(access.ready).toBe(false);
    await expect(invoke('conn:list')).rejects.toThrow(/锁定/);
    vi.advanceTimersByTime(10000);
    expect(runtime.stop).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
  });

  it('恢复时立即检查空闲时长，无需等待下一次轮询', () => {
    const { access } = fixture();
    vi.setSystemTime(Date.now() + 300000);
    powerMonitor.emit('resume');
    expect(access.ready).toBe(false);
  });

  it.each(['lock-screen', 'suspend'])('关闭空闲计时仍在 %s 时锁定', event => {
    const { access, runtime } = fixture({ idleMinutes: 0 });
    vi.advanceTimersByTime(600000);
    expect(access.ready).toBe(true);
    powerMonitor.emit(event);
    expect(access.ready).toBe(false);
    expect(runtime.stop).toHaveBeenCalledOnce();
  });

  it('未启用应用锁时系统锁屏和空闲均不锁定，主动锁定提示先设密码', async () => {
    const { access, invoke, runtime } = fixture({ enabled: false });
    vi.advanceTimersByTime(600000);
    powerMonitor.emit('lock-screen');
    await expect(invoke('security:lock')).rejects.toThrow(/主密码/);
    expect(access.ready).toBe(true);
    expect(runtime.stop).not.toHaveBeenCalled();
  });

  it('解锁等待停止完成，密码错误和运行环境启动失败都保持锁定', async () => {
    const { invoke, runtime, access, vault, status } = fixture();
    const stop = pause();
    runtime.stop.mockImplementationOnce(stop.wait);
    await invoke('security:lock');
    await stop.entered;
    const unlocking = invoke('security:unlock', 'wrong');
    await expect(invoke('security:unlock', 'correct')).rejects.toThrow(/正在处理/);
    expect(vault.unlock).not.toHaveBeenCalled();
    stop.resume();
    await expect(unlocking).rejects.toThrow(/主密码/);
    expect(runtime.start).not.toHaveBeenCalled();
    runtime.start.mockRejectedValueOnce(new Error('fixture startup failed'));
    await expect(invoke('security:unlock', 'correct')).rejects.toThrow();
    expect(status.locked).toBe(true);
    expect(access.ready).toBe(false);
    await expect(invoke('conn:list')).rejects.toThrow(/锁定/);
  });

  it('等待主密码验证期间再次收到系统锁屏，迟到的解锁结果无效', async () => {
    const { invoke, vault, access, status } = fixture({ locked: true });
    const verify = pause();
    vault.verify.mockImplementationOnce(verify.wait);
    const unlocking = invoke('security:unlock', 'correct');
    await verify.entered;
    powerMonitor.emit('lock-screen');
    verify.resume();
    await expect(unlocking).rejects.toThrow();
    expect(status.locked).toBe(true);
    expect(access.ready).toBe(false);
    await expect(invoke('conn:list')).rejects.toThrow(/锁定/);
  });

  it('清除连接凭据前验证密码，恢复运行环境后才重新开放业务和刷新窗口', async () => {
    const { invoke, runtime, access, reload } = fixture();
    await expect(invoke('security:clearCredentials', 'wrong')).rejects.toThrow(/主密码/);
    expect(runtime.stop).not.toHaveBeenCalled();
    expect(runtime.clearCredentials).not.toHaveBeenCalled();

    const restart = pause();
    runtime.start.mockImplementationOnce(restart.wait);
    const clearing = invoke('security:clearCredentials', 'correct');
    await restart.entered;
    expect(runtime.stop).toHaveBeenCalledBefore(runtime.clearCredentials);
    expect(runtime.clearCredentials).toHaveBeenCalledOnce();
    expect(access.ready).toBe(false);
    await expect(invoke('conn:list')).rejects.toThrow(/锁定/);
    vi.advanceTimersByTime(1);
    expect(reload).not.toHaveBeenCalled();
    restart.resume();
    await clearing;
    vi.advanceTimersByTime(1);
    expect(reload).toHaveBeenCalledOnce();
    await expect(invoke('conn:list')).resolves.toEqual(['private']);
  });

  it('校验清除请求期间锁屏则中止，不清除也不重启', async () => {
    const { invoke, runtime, vault } = fixture();
    const verify = pause();
    vault.verify.mockImplementationOnce(verify.wait);
    const clearing = invoke('security:clearCredentials', 'correct');
    await verify.entered;
    powerMonitor.emit('lock-screen');
    verify.resume();
    await expect(clearing).rejects.toThrow(/锁定/);
    expect(runtime.clearCredentials).not.toHaveBeenCalled();
    expect(runtime.start).not.toHaveBeenCalled();
  });
});

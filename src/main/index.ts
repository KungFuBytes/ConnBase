import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { app, BrowserWindow, dialog, ipcMain, safeStorage } from 'electron';
import { windowIcon } from './windowIcon';
import { AgentStore } from './agent/agentStore';
import { AgentOrchestrator } from './agent/orchestrator';
import { ConnectionRegistry } from './drivers/registry';
import { registerIpcHandlers } from './ipc/registerHandlers';
import { registerUpdates } from './updates/register';
import { registerToolHandlers } from './ipc/toolHandlers';
import { LocalBridgeServer } from './mcp/localBridgeServer';
import { CryptoStore } from './security/cryptoStore';
import { WorkspaceAccess } from './security/access';
import { registerLock } from './security/lock';
import { AppStore } from './storage/appStore';
import { installBundledPlugins } from './tools/bundledPlugins';

// Xinchuang Linux (Kylin / UOS / openEuler) optional GPU fallback
if (process.env.NEXUS_DISABLE_GPU === '1') {
  app.disableHardwareAcceleration();
}

// Preserve explicit profiles used by tests, standalone demos and managed installs.
const customProfile = app.commandLine.hasSwitch('user-data-dir');
const appData = app.getPath('appData');
if (!customProfile) {
  const target = path.join(appData, 'connbase');
  mkdirSync(target, { recursive: true });
  app.setPath('userData', target);
}

let mainWindow: BrowserWindow | null = null;
const registry = new ConnectionRegistry();
let mcpBridge: LocalBridgeServer | null = null;

// Two writers to one profile could restore its previous lock settings from memory.
const ownsProfile = app.requestSingleInstanceLock();
if (!ownsProfile) app.quit();
app.on('second-instance', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
});

function createMainWindow(): void {
  mainWindow = new BrowserWindow({
    icon: windowIcon(),
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 660,
    frame: false,
    titleBarStyle: 'hidden',
    backgroundColor: '#f5f8fa',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  const devUrl = !app.isPackaged && process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    mainWindow.loadURL(devUrl);
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
  }
}

app.whenReady().then(async () => {
  if (!ownsProfile) return;
  const userDataDir = app.getPath('userData');
  const vault = new CryptoStore(safeStorage);
  const access = new WorkspaceAccess(vault, () => mainWindow);
  registerUpdates(access, userDataDir);
  let runtime: ReturnType<typeof openRuntime> | undefined;

  function openRuntime() {
    const store = new AppStore(userDataDir, vault);
    const agentStore = new AgentStore(userDataDir, vault);
    const activeWindow = () => access.ready ? mainWindow : null;
    const { scripts, panels, shutdown } = registerToolHandlers(
      activeWindow, userDataDir, registry, store.getSettings().theme, vault);
    const orchestrator = new AgentOrchestrator(store, registry, agentStore, signal => scripts.capabilities.agentTools(signal));
    const cliScriptPath = app.isPackaged
      ? path.join(process.resourcesPath, 'app.asar.unpacked', 'dist-electron', 'cli.cjs')
      : path.join(__dirname, 'cli.cjs');
    const bridge = new LocalBridgeServer(userDataDir, cliScriptPath, store, registry, agentStore, scripts.capabilities, access);
    mcpBridge = bridge;
    registerIpcHandlers({
      access, getMainWindow: activeWindow, store, registry, agentStore, orchestrator, mcpBridge: bridge,
      onThemeChanged: theme => panels.setTheme(theme),
    });
    return { store, agentStore, bridge, orchestrator, shutdown };
  }

  const lifecycle = {
    async start() {
      runtime ??= openRuntime();
      runtime.store.resume();
      if (runtime.agentStore.getConfig().mcpBridge.enabled) await runtime.bridge.start();
    },
    async stop() {
      if (!runtime) return;
      try {
        runtime.orchestrator.abortAll();
        runtime.shutdown();
        await Promise.all([registry.disconnectAll(), runtime.bridge.stop()]);
      } finally {
        runtime.agentStore.suspend();
        if (vault.status().locked) runtime.store.suspend();
      }
    },
    reseal() { runtime!.store.reseal(); },
    clearCredentials() { runtime!.store.clearCredentials(); },
  };

  try {
    vault.prepare(userDataDir);
    if (app.isPackaged && process.platform === 'win32') {
      await installBundledPlugins(userDataDir, path.join(app.getAppPath(), 'dist-electron', 'bundled-plugins.json'),
        path.join(process.resourcesPath, 'bundled-plugins'));
    }
    LocalBridgeServer.removeDiscoveryFile(userDataDir);
    const { lock, activity } = registerLock(access, lifecycle);
    ipcMain.on('security:activity', (event) => {
      if (mainWindow && event.sender === mainWindow.webContents &&
          event.senderFrame === event.sender.mainFrame) activity();
    });
    app.on('browser-window-created', (_event, win) => {
      win.webContents.on('before-input-event', activity);
    });
    app.on('window-all-closed', () => {
      if (access.ready) lock();
    });
    if (!vault.status().locked) {
      await lifecycle.start();
      access.resume();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : '请检查工作台和 AI 配置文件。';
    dialog.showErrorBox('ConnBase 无法加载本地配置', message + '\n配置目录为 ' + userDataDir + '\n原数据已保留。');
    app.quit();
    return;
  }

  createMainWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', async () => {
  await Promise.all([
    registry.disconnectAll().catch(() => {}),
    mcpBridge?.stop().catch(() => {}),
  ]);
});

import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { app, BrowserWindow, dialog, ipcMain, protocol, safeStorage } from 'electron';
import {assetScheme} from './plugins/panelAssets';
import { windowIcon } from './windowIcon';
import { AgentStore } from './agent/agentStore';
import { AgentOrchestrator } from './agent/orchestrator';
import { ConnectionRegistry } from './drivers/registry';
import { registerIpcHandlers } from './ipc/registerHandlers';
import { protectGridDrafts } from '@workbench/backend';
import { registerUpdates } from './updates/register';
import { registerDiagnostics } from './diagnostics/register';
import { registerToolHandlers } from './ipc/toolHandlers';
import { LocalBridgeServer } from './mcp/localBridgeServer';
import { CryptoStore } from './security/cryptoStore';
import { WorkspaceAccess } from './security/access';
import { registerLock } from './security/lock';
import { AppStore } from './storage/appStore';
import { installBundledPlugins, recoverBundledPlugins } from './tools/bundledPlugins';

// Xinchuang Linux (Kylin / UOS / openEuler) optional GPU fallback
if (process.env.NEXUS_DISABLE_GPU === '1') {
  app.disableHardwareAcceleration();
}

// Preserve explicit profiles used by tests, standalone demos and managed installs.
// AppImage launchers may add this switch automatically on hosts without user namespaces.
// Never open the vault or forward an unsafe launch to an existing workspace.
const unsafeLinux = app.isPackaged && process.platform === 'linux' && app.commandLine.hasSwitch('no-sandbox');
const customProfile = app.commandLine.hasSwitch('user-data-dir');
const appData = app.getPath('appData');
if (!unsafeLinux && !customProfile) {
  const target = path.join(appData, 'connbase');
  mkdirSync(target, { recursive: true });
  app.setPath('userData', target);
}

let mainWindow: BrowserWindow | null = null;
const registry = new ConnectionRegistry();
let mcpBridge: LocalBridgeServer | null = null;

// Two writers to one profile could restore its previous lock settings from memory.
const ownsProfile = !unsafeLinux && app.requestSingleInstanceLock();
if (!unsafeLinux && !ownsProfile) app.quit();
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
  protectGridDrafts(mainWindow);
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

protocol.registerSchemesAsPrivileged([{scheme:assetScheme,
  privileges:{standard:true,secure:true,supportFetchAPI:true,corsEnabled:true}}]);

app.whenReady().then(async () => {
  if (unsafeLinux) {
    console.error('ConnBase: SANDBOX_REQUIRED');
    dialog.showErrorBox('ConnBase 无法安全启动',
      '启动参数已关闭浏览器沙箱，工作台未打开。请移除禁用沙箱的参数。若使用 AppImage，请改用适合当前系统的 DEB 或 RPM 安装包。');
    app.exit(1);
    return;
  }
  if (!ownsProfile) return;
  const userDataDir = app.getPath('userData');
  const vault = new CryptoStore(safeStorage);
  const access = new WorkspaceAccess(vault, () => mainWindow);
  registerUpdates(access, userDataDir);
  const diagnostics = registerDiagnostics(access, userDataDir);
  let runtime: ReturnType<typeof openRuntime> | undefined;
  const bundles = process.versions.electron && app.isPackaged
    ? [userDataDir, path.join(app.getAppPath(), 'dist-electron', 'bundled-plugins.json'),
       path.join(process.resourcesPath, 'bundled-plugins')] as const : undefined;
  let checkedPlugins = false;

  function openRuntime() {
    const store = new AppStore(userDataDir, vault);
    const agentStore = new AgentStore(userDataDir, vault);
    const activeWindow = () => access.ready ? mainWindow : null;
    const { storage, listForSync, scripts, panels, snapshots, shutdown, onPrivacyChanged } = registerToolHandlers(
      activeWindow, userDataDir, registry, store.getSettings().theme, vault, () => agentStore.getConfig().schemaOnlyPrivacy,
      id=>store.getConnectionById(id));
    store.attachSyncSources({agent:agentStore,storage,list:listForSync});
    panels.setEnvironment(store.getSettings());
    const orchestrator = new AgentOrchestrator(store, registry, agentStore,
      signal => scripts.capabilities.agentTools(signal), panels.ai,
      (signal,check)=>scripts.capabilities.agentTools(signal,true,check));
    const cliScriptPath = process.versions.electron && app.isPackaged
      ? path.join(process.resourcesPath, 'app.asar.unpacked', 'dist-electron', 'cli.cjs')
      : path.join(__dirname, 'cli.cjs');
    const bridge = new LocalBridgeServer(userDataDir, cliScriptPath, store, registry, agentStore, scripts.capabilities, access);
    mcpBridge = bridge;
    registerIpcHandlers({
      access, getMainWindow: activeWindow, store, registry, snapshots, agentStore, orchestrator, mcpBridge: bridge,
      events:panels.events,
      onPrivacyChanged,
      onPanelSettingsChanged: settings => panels.setEnvironment(settings),
      checkPanelDraft:(request,id)=>panels.edits.requireDraft(request,id),
    });
    return { store, agentStore, bridge, orchestrator, shutdown };
  }

  const lifecycle = {
    async start() {
      runtime ??= openRuntime();
      runtime.store.resume();
      if (bundles && !checkedPlugins) {
        const epoch = access.epoch;
        const unlocked = () => epoch === access.epoch && !vault.status().locked;
        try {
          await recoverBundledPlugins(...bundles, async backup => {
            const options: Electron.MessageBoxOptions = {
              type: 'warning', title: 'ConnBase · 更新插件',
              message: '当前版本无法加载原插件，是否备份并安装本版随附插件？',
              detail: '原插件目录将完整保留在：\n' + backup +
                '\n\n将启用全部随附插件，包括此前禁用或卸载的插件。第三方插件需另行安装，请重新检查授权。保存的连接和数据库不受影响。取消后本次不加载旧插件，重启可再次选择。',
              buttons: ['取消', '备份并安装随附插件'], defaultId: 0, cancelId: 0, noLink: true,
            };
            const result = await (mainWindow ? dialog.showMessageBox(mainWindow, options) : dialog.showMessageBox(options));
            return result.response === 1;
          }, unlocked);
        } catch (error) {
          if (unlocked()) dialog.showErrorBox('ConnBase 无法安装随附插件',
            error instanceof Error ? error.message : '请检查插件目录并重启。');
        }
        if (!unlocked()) throw new Error('工作空间已锁定。');
        checkedPlugins = true;
      }
      if (runtime.agentStore.getConfig().mcpBridge.enabled) await runtime.bridge.start();
      diagnostics.schedule();
    },
    async stop() {
      diagnostics.pause();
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
    if (bundles) await installBundledPlugins(...bundles);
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

app.on('will-quit', async () => {
  await Promise.all([
    registry.disconnectAll().catch(() => {}),
    mcpBridge?.stop().catch(() => {}),
  ]);
});

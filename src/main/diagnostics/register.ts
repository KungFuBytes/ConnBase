import { app } from 'electron';
import type { WorkspaceAccess } from '../security/access';
import { setPluginReporter } from './capture';
import { DiagnosticService } from './service';

declare const __CONNBASE_DIAGNOSTICS_ORIGIN__: string;

export function registerDiagnostics(access: WorkspaceAccess, profile: string) {
  const service = new DiagnosticService(profile, __CONNBASE_DIAGNOSTICS_ORIGIN__, () => access.ready, state => {
    access.window()?.webContents.send('diagnostics:changed', state);
  });
  access.handle('diagnostics:state', () => service.snapshot());
  access.handle('diagnostics:configure', (_, enabled) => service.configure(enabled));
  access.handle('diagnostics:retry', async () => {
    await service.flush();
    return service.snapshot();
  });
  // The renderer cannot supply a payload, a destination, or any plugin identity.
  access.handle('diagnostics:renderer', (_, code) => {
    service.capture({ source: 'renderer', code });
  });

  setPluginReporter((code, tool) => service.capture({
    source: 'plugin', code, pluginId: tool.id, pluginVersion: tool.version,
  }));
  // Monitor only. Never intercept or change Node's fatal exception policy.
  process.on('uncaughtExceptionMonitor', (_, cause) => service.capture({
    source: 'main', code: cause === 'unhandledRejection' ? 'unhandled_rejection' : 'uncaught_exception',
  }));
  app.on('render-process-gone', (_, contents, details) => {
    if (contents === access.window()?.webContents && !['clean-exit', 'killed'].includes(details.reason)) {
      service.capture({ source: 'renderer', code: 'render_process_gone' });
    }
  });
  app.on('child-process-gone', (_, details) => {
    if (details.name !== 'ConnBase Plugin' && !['clean-exit', 'killed'].includes(details.reason)) {
      service.capture({ source: 'main', code: 'child_process_gone' });
    }
  });
  app.once('before-quit', () => {
    setPluginReporter();
    service.pause();
  });
  return service;
}

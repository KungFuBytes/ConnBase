import type { NexusApi } from '../../shared/types/ipc';

export function isElectronAvailable(): boolean {
  return typeof window !== 'undefined' && Boolean(window.nexusApi);
}

export function getApi(): NexusApi {
  if (!window.nexusApi) {
    throw new Error('ConnBase Electron IPC bridge is unavailable in standalone browser mode.');
  }
  return window.nexusApi;
}

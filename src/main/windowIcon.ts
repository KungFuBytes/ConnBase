import { app } from 'electron';
import { join } from 'node:path';

// Vite copies the public artwork into dist for the packaged desktop.
export function windowIcon(): string {
  return join(app.getAppPath(), app.isPackaged ? 'dist' : 'public', 'connbase.png');
}

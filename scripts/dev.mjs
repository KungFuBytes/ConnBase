import { spawn } from 'node:child_process';
import http from 'node:http';
import { createRequire } from 'node:module';
import { buildElectron } from './build-electron.mjs';

const require = createRequire(import.meta.url);
const electronPath = require('electron');

function waitForServer(url, timeoutMs = 30000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      const req = http.get(url, (res) => {
        res.resume();
        resolve();
      });
      req.on('error', () => {
        if (Date.now() - start > timeoutMs) {
          reject(new Error(`Timed out waiting for ${url}`));
        } else {
          setTimeout(check, 250);
        }
      });
    };
    check();
  });
}

async function main() {
  console.log('[dev] Building Electron main & preload...');
  await buildElectron(false);

  const viteCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const viteProc = spawn(viteCmd, ['vite', '--port', '5173', '--strictPort'], {
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });

  await waitForServer('http://localhost:5173');
  console.log('[dev] Vite ready on http://localhost:5173 — launching Electron...');

  const { mainCtx, preloadCtx, sandboxCtx, cliCtx } = await buildElectron(true);

  const electronProc = spawn(electronPath, ['.'], {
    stdio: 'inherit',
    env: {
      ...process.env,
      VITE_DEV_SERVER_URL: 'http://localhost:5173',
    },
  });

  const cleanup = async () => {
    await mainCtx.dispose().catch(() => {});
    await Promise.all([preloadCtx, sandboxCtx, cliCtx].map(ctx=>ctx.dispose().catch(() => {})));
    if (!viteProc.killed) viteProc.kill();
    if (!electronProc.killed) electronProc.kill();
    process.exit(0);
  };

  electronProc.on('close', cleanup);
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

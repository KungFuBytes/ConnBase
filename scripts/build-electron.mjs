import { guestNotices } from './guest-notices.mjs';
import { mkdir } from 'node:fs/promises';
import * as esbuild from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

const external = ['electron','papaparse','uuid'];

const aliasPlugin = {
  name: 'alias-shared',
  setup(build) {
    build.onResolve({ filter: /^@shared\// }, (args) => {
      const sub = args.path.replace(/^@shared\//, '');
      return { path: path.resolve(root, 'src/shared', `${sub}.ts`) };
    });
    build.onResolve({ filter: /^@main\// }, (args) => {
      const sub = args.path.replace(/^@main\//, '');
      return { path: path.resolve(root, 'src/main', `${sub}.ts`) };
    });
  },
};

export async function buildElectron(watch = false) {
  const dist=path.join(root,'dist-electron');
  await mkdir(dist,{recursive:true});
  await guestNotices(root,dist);
  const common = {
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    sourcemap: true,
    external,
    alias: { '@host':root, '@workbench':path.join(root,'plugins/workbenches/data/src'), '@studio':path.join(root,'plugins/workbenches/data/src') },
    plugins: [aliasPlugin],
    logLevel: 'info',
  };

  const mainOpts = {
    ...common,
    define: {
      __CONNBASE_UPDATE_ORIGIN__: JSON.stringify(process.env.CONNBASE_UPDATE_ORIGIN || ''),
      __CONNBASE_DIAGNOSTICS_ORIGIN__: JSON.stringify(process.env.CONNBASE_DIAGNOSTICS_ORIGIN || ''),
    },
    entryPoints: [path.resolve(root, 'src/main/index.ts')],
    outfile: path.resolve(root, 'dist-electron/main.cjs'),
  };

  const preloadOpts = {
    ...common,
    loader: { '.css': 'text' },
    entryPoints: {
      preload:path.resolve(root,'src/main/preload.ts'),
      'panel-preload':path.resolve(root,'src/main/plugins/panelPreload.ts'),
      'link-consent':path.resolve(root,'src/main/plugins/linkConsentPreload.ts'),
    },
    outdir:dist, outExtension:{'.js':'.cjs'},
  };

  const sandboxOpts = {
    ...common,
    entryPoints: [path.resolve(root,'src/main/plugins/sandbox.ts')],
    outfile: path.resolve(root,'dist-electron/sandbox.cjs'),
    external: [],
    sourcemap: false,
  };

  const cliOpts = {
    ...common,
    loader: { '.css': 'text' },
    entryPoints: [path.resolve(root, 'src/cli/index.ts')],
    outfile: path.resolve(root, 'dist-electron/cli.cjs'),
    banner: { js: '#!/usr/bin/env node' },
    external: [],
  };

  if (watch) {
    const mainCtx = await esbuild.context(mainOpts);
    const preloadCtx = await esbuild.context(preloadOpts);
    const cliCtx = await esbuild.context(cliOpts);
    const sandboxCtx = await esbuild.context(sandboxOpts);
    await Promise.all([mainCtx.watch(), preloadCtx.watch(), cliCtx.watch(), sandboxCtx.watch()]);
    return { mainCtx, preloadCtx, cliCtx, sandboxCtx };
  } else {
    // Standalone QA helper. Keep it outside the desktop payload and exclude developer credentials.
    const fixtures = esbuild.build({
      ...common, external: ['electron'], sourcemap: false,
      entryPoints: [path.resolve(root, 'tests/fixtures/offlineProfile.ts')],
      outfile: path.resolve(root, 'dist-fixtures/offline-profile.cjs'),
    });
    await Promise.all([esbuild.build(mainOpts), esbuild.build(preloadOpts), esbuild.build(cliOpts), esbuild.build(sandboxOpts), fixtures]);
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  buildElectron(false).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

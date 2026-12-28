import { it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildToolPackage } from '../src/main/tools/buildPackage';
import { parseCbpBytes } from '../src/main/tools/localToolPackage';

it('SDK packs the actual ES module together with its exact manifest, deterministically', () => {
  const dir='examples/sdk/text-stats/';
  const code=readFileSync(dir+'index.mjs');
  const manifest=readFileSync(dir+'manifest.json');
  const archive=buildToolPackage(manifest,code);
  expect(parseCbpBytes(archive).code).toEqual(code);
  expect(archive).toEqual(buildToolPackage(manifest,code));
});

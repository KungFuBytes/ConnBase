import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildTool } from '../../plugins/tools/shared/build.mjs';

// Always exercise current panel sources without changing any published examples.
export function packPanel(project, profile, name, env) {
  const cli = (...args) => execFileSync(process.execPath, [join(project,'dist-sdk','cli.cjs'), ...args],
    {cwd:profile, env, windowsHide:true});
  const target = join(profile, name);
  if (name === 'word-panel') {
    cli('init', target, '--panel');
  } else {
    const source = join(project, 'plugins', 'tools', name);
    mkdirSync(target);
    copyFileSync(join(source, 'manifest.json'), join(target, 'manifest.json'));
    buildTool(target, source, JSON.parse(readFileSync(join(target, 'manifest.json'), 'utf8')));
  }
  const archive = target+'.cbp';
  cli('pack', target, archive);
  return archive;
}

export async function checkPanelTheme(page, frame, theme) {
  const selector = 'html[data-cb-theme="'+theme+'"]';
  await page.locator(selector).waitFor();
  await frame.locator(selector).waitFor();
  const properties = ['--cb-panel', '--cb-text', '--cb-primary', '--cb-control-height', '--cb-space-3'];
  const tokens = keys => keys.map(key => getComputedStyle(document.documentElement).getPropertyValue(key).trim());
  const expected = await page.evaluate(tokens, properties);
  assert.ok(expected.every(Boolean));
  const actual = await frame.locator('body.cbui-panel').evaluate((body, keys) => {
    const root = getComputedStyle(body.ownerDocument.documentElement);
    return keys.map(key => root.getPropertyValue(key).trim());
  }, properties);
  // Vite shortens #ffffff to #fff while the sandbox receives the source stylesheet.
  const normalize = value => value.replace(/^#([a-f0-9])([a-f0-9])([a-f0-9])$/i, '#$1$1$2$2$3$3');
  assert.deepEqual(actual.map(normalize), expected.map(normalize));
  const height = await frame.locator('.cbui-button[data-variant="primary"]').evaluate(el=>getComputedStyle(el).height);
  assert.equal(height, expected[3]);
  return frame.locator('body').evaluate(el => getComputedStyle(el).backgroundColor);
}

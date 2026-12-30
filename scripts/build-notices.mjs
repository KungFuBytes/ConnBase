// Include license texts for the desktop and the redistributable connector bundles.
// Walk installed production dependencies so different versions keep separate notices.
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const read = (dir, file) => readFileSync(join(dir, file), 'utf8').replace(/\r\n/g, '\n').trim();
const visited = new Set();
const notices = new Map();

function licenseText(dir, name) {
  const files = readdirSync(dir);
  const texts = files.filter(file => /^(?:licen[cs]e|copying|notice|copyright)/i.test(file));
  if (name === 'sql.js') texts.push('AUTHORS'); // Explicitly referenced in its license.
  if (texts.length) return texts.sort().map(file => read(dir, file)).join('\n\n');
  // pgpass, pg-types and railroad-diagrams ship their license in README.md.
  const readme = files.find(file => /^readme\.md$/i.test(file));
  const body = readme && read(dir, readme);
  const heading = body?.search(/^(?:## )?licen[cs]e\s*$/im);
  if (heading >= 0) return body.slice(heading);
  throw new Error('Missing license text for ' + name);
}

function visit(folder) {
  const dir = realpathSync(folder);
  if (visited.has(dir)) return;
  visited.add(dir);
  const pkg = JSON.parse(read(dir, 'package.json'));
  if (pkg.name === 'dmdb') throw new Error('dmdb is excluded from redistribution');
  if (dir !== root && !pkg.name.startsWith('@connbase/')) {
    const title = pkg.name + '@' + pkg.version;
    const text = licenseText(dir, pkg.name);
    if (!text || text.includes('\uFFFD') || text.includes('\0')) throw new Error('Invalid license text for ' + title);
    notices.set(title, text);
  }
  const require = createRequire(join(dir, 'package.json'));
  for (const name of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
    // Resolve from the package's own location, including pnpm's virtual store.
    // Reading package.json through exports would exclude packages with private manifests.
    const child = require.resolve.paths(name + '/package.json').map(base => join(base, name)).find(candidate => {
      const path = relative(root, candidate);
      return !isAbsolute(path) && !path.startsWith('..' + sep) && existsSync(join(candidate, 'package.json'));
    });
    if (child) visit(child);
    else if (!pkg.optionalDependencies?.[name]) throw new Error('Missing installed dependency ' + name + ' of ' + pkg.name);
  }
}

visit(root);
// These devDependencies also contribute runtime code or styles.
for (const name of ['quickjs-emscripten-core', '@jitl/quickjs-singlefile-cjs-release-sync', 'tailwindcss']) {
  visit(join(root, 'node_modules', name));
}
const core = process.argv.includes('--windows-core');
const connectors = join(root, 'plugins', 'connectors');
for (const name of core ? [] : readdirSync(connectors)) {
  if (name !== 'dameng' && existsSync(join(connectors, name, 'manifest.json'))) visit(join(connectors, name));
}

const sections = [
  'ConnBase\n\n' + read(root, 'LICENSE'),
  (core ? 'Third-party notices for ConnBase Core\n' : 'Third-party notices for the desktop and bundled plugins\n') +
  'This list includes transitive dependencies, some of which may be unused in this build.\n' +
  (core ? 'See NODE-LICENSE.txt, WebView2-LICENSE.txt and WebView2-NOTICE.txt for runtime notices.'
    : 'See LICENSE.electron.txt and LICENSES.chromium.html in the application directory for runtime notices.'),
  ...[...notices.keys()].sort().map(title => title + '\n\n' + notices.get(title)),
];
const output = sections.join('\n\n' + '='.repeat(72) + '\n\n') + '\n';
if (output.includes(root) || output.includes(root.replaceAll('\\', '/'))) throw new Error('Unexpected local build path');
const destination = core ? join(root,'release/core-win') : join(root, 'dist-electron');
mkdirSync(destination, { recursive: true });
writeFileSync(join(destination, 'THIRD-PARTY-NOTICES.txt'), output);
console.log('Collected license notices for ' + notices.size + ' dependencies.');

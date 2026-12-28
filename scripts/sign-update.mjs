import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, writeFile, lstat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('../', import.meta.url));
const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const trust = JSON.parse(await readFile(join(root, 'src/main/updates/trust.json'), 'utf8'));
const [platform, arch, variant, file, noteFile, policy = 'normal', mirror = 'both'] = process.argv.slice(2);
const variants = { win32: ['setup', 'portable'], darwin: ['dmg'], linux: ['deb', 'rpm', 'AppImage'] };
assert.ok(Object.hasOwn(variants, platform) && variants[platform].includes(variant) && ['x64','arm64'].includes(arch)
  && file && noteFile && ['normal','recommended','required'].includes(policy) && ['both','github','gitee'].includes(mirror)
  && process.argv.length <= 9,
  'pnpm update:sign <platform> <arch> <variant> <file> <notes.md> [normal|recommended|required] [both|github|gitee]');
assert.ok(version.length <= 64 && /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?$/.test(version)
  && !version.slice(version.indexOf('-') + 1).split('.').some(part => /^0\d+$/.test(part)), '请检查 package.json 版本');
const name = basename(file);
const prefix = trust.edition === 'market' ? 'ConnBase-Market-' : 'ConnBase-';
const format = platform === 'win32' ? (variant === 'setup' ? 'Setup' : 'Portable') : variant;
const suffix = platform === 'win32' ? 'exe' : variant;
assert.equal(name, prefix + format + '-' + version + '-' + arch + '.' + suffix, '安装包名称、版本或平台不符');
const stat = await lstat(file);
assert.ok(stat.isFile() && stat.size > 0 && stat.size <= 2147483648, '文件大小无效');
const notes = (await readFile(noteFile, 'utf8')).trim();
assert.ok(notes && notes.length <= 4000, '更新说明应为 1 到 4000 个字符');
const hash = createHash('sha256');
for await (const part of createReadStream(file)) hash.update(part);
const payload = Buffer.from(JSON.stringify({
  version, platform, arch, variant, channel: version.includes('-') ? 'beta' : 'stable',
  policy, notes, size: stat.size, sha256: hash.digest('hex'),
  urls: (mirror === 'both' ? ['github', 'gitee'] : [mirror]).map(key => trust[key] + 'v' + version + '/' + name),
}));
const privateKey = createPrivateKey(await readFile(process.env.CONNBASE_UPDATE_KEY ||
  join(homedir(), '.connbase', 'signing', 'desktop-update.pem')));
const publicKey = createPublicKey(privateKey);
assert.ok(privateKey.asymmetricKeyType === 'ed25519' &&
  publicKey.export({ type: 'spki', format: 'der' }).toString('base64') === trust.publicKey,
  '签名密钥不属于当前发行版');
const signature = sign(null, payload, privateKey);
assert.ok(verify(null, payload, publicKey, signature), '签名验证失败');
const output = join(dirname(file), ['ConnBase', platform, arch, variant].join('-') + '.update.json');
await writeFile(output, JSON.stringify({ payload: payload.toString('base64'), signature: signature.toString('base64') }) + '\n',
  { flag: 'wx' });
console.log('更新签名已生成', basename(output), version);

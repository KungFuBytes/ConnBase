import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { signingKey } from './driver-signing.mjs';

const target = new URL('../src/main/tools/driverPublicKey.ts', import.meta.url);

function readOptional(path) {
  try { return readFileSync(path, 'utf8'); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

function loadKey(existingPublicKey) {
  const pem = readOptional(signingKey);
  if (pem !== undefined) {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('本机签名需要 Ed25519 私钥。');
    return key;
  }
  if (process.env.CONNBASE_SIGNING_KEY || existingPublicKey !== undefined) {
    throw new Error('找不到指定的签名私钥。请核对路径或恢复原密钥。');
  }
  const { privateKey } = generateKeyPairSync('ed25519');
  mkdirSync(dirname(signingKey), { recursive: true, mode: 0o700 });
  writeFileSync(signingKey, privateKey.export({ format: 'pem', type: 'pkcs8' }), {
    flag: 'wx', mode: 0o600,
  });
  return privateKey;
}

const existing = readOptional(target);
const privateKey = loadKey(existing);
const pem = createPublicKey(privateKey).export({ format: 'pem', type: 'spki' });
const source = 'export const DRIVER_PUBLIC_KEY = ' + JSON.stringify(pem) + ';\n';
if (existing === undefined) {
  writeFileSync(target, source, { flag: 'wx' });
} else if (existing !== source) {
  throw new Error('该工作区使用其他签名公钥。请恢复配套的私钥，或在新的工作区初始化。');
}
console.log('已核对本机构建所用的驱动公钥。');

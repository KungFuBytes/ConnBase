import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CryptoStore } from '../src/main/security/cryptoStore';
import { AppStore } from '../src/main/storage/appStore';
import { testCrypto } from './fixtures/testCrypto';

let dir: string;
let file: string;
const raw = () => readFileSync(file, 'utf8');
const password = 'sample master password';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cb-seal-'));
  file = join(dir, 'nexusdb-store.json');
});
afterEach(() => { rmSync(dir, { force: true, recursive: true }); });

it('requires OS storage and leaves no local fallback key or empty working copy', () => {
  const unavailable = new CryptoStore({
    isEncryptionAvailable: () => false,
    encryptString: vi.fn(), decryptString: vi.fn(),
  });
  expect(() => unavailable.prepare(dir)).toThrow(/安全存储不可用/);
  expect(() => new AppStore(dir, unavailable)).toThrow(/安全存储不可用/);
  expect(() => unavailable.encrypt('secret')).toThrow(/安全存储不可用/);
  expect(existsSync(file)).toBe(false);
  expect(existsSync(join(dir,'.nexus-master.key'))).toBe(false);
});

it('protects even values resembling cipher text, rejecting legacy and unprotected input', () => {
  const crypto = testCrypto(dir);
  for (const value of ['enc:safe:credential', 'enc:aes:test', '密钥😀', undefined, '']) {
    const encrypted = crypto.encrypt(value);
    if (value) expect(encrypted).toMatch(/^enc:safe:/);
    expect(testCrypto(dir).decrypt(encrypted)).toBe(value);
  }
  for (const input of ['enc:aes:abc','plain','enc:safe:!']) expect(() => crypto.decrypt(input)).toThrow();
});

it('preserves damaged, unsupported or foreign profiles without rewriting them', () => {
  const vault = testCrypto(dir);
  new AppStore(dir, vault);
  const original = raw();
  const sealed = JSON.parse(original);
  expect(() => new AppStore(dir, testCrypto(dir + '-other'))).toThrow(/保留/);
  expect(raw()).toBe(original);
  for (const data of ['{', vault.openWorkspace(original), JSON.stringify({...sealed, version:1}),
    JSON.stringify({...sealed, idleMinutes:5}), JSON.stringify({...sealed, confirmProduction:false}),
    JSON.stringify({...sealed, payload:Buffer.from('altered'.repeat(8)).toString('base64')})]) {
    writeFileSync(file,data);
    expect(() => new AppStore(dir, testCrypto(dir))).toThrow(/保留/);
    expect(raw()).toBe(data);
  }
});

it('opens with the OS account, then requires the independent password on lock and restart', async () => {
  const vault = testCrypto(dir);
  const store = new AppStore(dir, vault);
  expect(vault.status()).toMatchObject({enabled:false,locked:false,idleMinutes:15,confirmProduction:true});
  const next = testCrypto(dir);
  next.prepare(dir);
  expect(new AppStore(dir,next).getSettings()).toEqual(store.getSettings());
  const expected = store.getSettings();
  const sensitive = vault.encrypt('stored secret');
  const persist = () => store.reseal();
  for (const bad of ['short',' '.repeat(12),'a'.repeat(129)]) {
    await expect(vault.configure('',bad,15,true,persist)).rejects.toThrow(/主密码/);
  }
  await vault.configure('',password,5,true,persist);
  const sealed = raw();
  expect(sealed).not.toContain(password);
  vault.lock();
  expect(() => vault.decrypt(sensitive)).toThrow(/锁定/);
  expect(() => vault.encrypt('test')).toThrow(/锁定/);
  expect(() => store.reseal()).toThrow(/锁定/);
  expect(() => vault.openWorkspace(sealed)).toThrow();
  const restarted = testCrypto(dir);
  restarted.prepare(dir);
  expect(restarted.status()).toMatchObject({enabled:true, locked:true, idleMinutes:5});
  await expect(restarted.unlock('incorrect password')).rejects.toThrow();
  expect(restarted.status().locked).toBe(true);
  expect(raw()).toBe(sealed);
  await restarted.unlock(password);
  const reloaded = new AppStore(dir,restarted);
  expect(() => store.getSettings()).toThrow(/锁定/);
  expect(reloaded.getSettings()).toEqual(expected);
  expect(restarted.decrypt(sensitive)).toBe('stored secret');
},20000);

it('requires the current password for rotation, rolls back failed writes and supports removing the lock', async () => {
  const vault = testCrypto(dir);
  const store = new AppStore(dir,vault);
  const persist = () => store.reseal();
  await vault.configure('',password,15,true,persist);
  const snapshot = raw();
  await expect(vault.configure('bad password','',0,false,persist)).rejects.toThrow();
  await expect(vault.configure(password,'',0,false,()=>{throw Error('write error');})).rejects.toThrow('write error');
  expect(vault.status()).toMatchObject({enabled:true, idleMinutes:15,confirmProduction:true});
  expect(raw()).toBe(snapshot);
  const changed = 'replacement password';
  await vault.configure(password,changed,30,false,persist);
  vault.lock();
  await expect(vault.unlock(password)).rejects.toThrow();
  await vault.unlock(changed);
  await vault.configure(changed,'',0,true,persist);
  const next = testCrypto(dir);
  next.prepare(dir);
  expect(next.status()).toMatchObject({locked:false, enabled:false, confirmProduction:true});
  expect(new AppStore(dir,next).getSettings()).toEqual(store.getSettings());
},30000);

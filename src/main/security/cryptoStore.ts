import { createCipheriv, createDecipheriv, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LOCK_MINUTES, type SecurityStatus } from '../../shared/types/security';

interface SystemStorage {
  readonly webServiceKey?:true;
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
  getSelectedStorageBackend?(): string;
}

interface Header {
  version: 2;
  wrappedKey: string;
  salt: string | null;
  idleMinutes: number;
  confirmProduction: boolean;
}
const prefix = 'enc:safe:';
const invalid = '无法读取 nexusdb-store.json，保险箱格式无效或数据受损，原文件已保留。';
const keyContext = 'ConnBase workspace key v2';

function bytes(value: string, length?: number) {
  const result = Buffer.from(value, 'base64');
  if (!value || result.toString('base64') !== value || (length !== undefined && result.length !== length)) {
    throw new Error(invalid);
  }
  return result;
}

export function seal(key: Buffer, data: Buffer, context: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(context));
  return Buffer.concat([iv, cipher.update(data), cipher.final(), cipher.getAuthTag()]).toString('base64');
}

export function unseal(key: Buffer, value: string, context: string) {
  const raw = bytes(value);
  if (raw.length <= 28) throw new Error(invalid);
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(raw.subarray(-16));
  return Buffer.concat([decipher.update(raw.subarray(12, -16)), decipher.final()]);
}

export function passwordKey(password: string, salt: string, label='主密码'): Promise<Buffer> {
  if (typeof password !== 'string' || !password.trim() || password.length > 256 ||
      Array.from(password).length < 10 || Array.from(password).length > 128 ||
      Buffer.from(password).toString() !== password) {
    throw new Error(label+'需为 10 至 128 个字符，不能全为空白。');
  }
  return new Promise((resolve, reject) => {
    scrypt(password, bytes(salt, 16), 32, { N: 131072, r: 8, p: 1, maxmem: 192 * 1024 * 1024 },
      (err, key) => err ? reject(err) : resolve(key));
  });
}

function readEnvelope(raw: string): {header: Header; payload: string} {
  try {
    const {version, wrappedKey, salt, idleMinutes, confirmProduction, payload, ...other} = JSON.parse(raw);
    if (version !== 2 || Object.keys(other).length || typeof wrappedKey !== 'string' ||
        !wrappedKey.startsWith(prefix) || typeof payload !== 'string' ||
        typeof confirmProduction !== 'boolean' || !LOCK_MINUTES.includes(idleMinutes)) throw new Error();
    if (salt !== null) bytes(salt, 16);
    return { header: { version, wrappedKey, salt, idleMinutes, confirmProduction }, payload };
  } catch { throw new Error(invalid); }
}

/** OS protection is mandatory. A master password additionally wraps the random workspace key. */
export class CryptoStore {
  private key?: Buffer;
  private header?: Header;

  constructor(private readonly storage: SystemStorage) {}

  private requireSystem() {
    const available = this.storage?.isEncryptionAvailable();
    const backend = process.platform === 'linux' ? this.storage?.getSelectedStorageBackend?.() : undefined;
    if (!available || (process.platform === 'linux' && (!backend || backend === 'basic_text' || backend === 'unknown'))) {
      throw new Error('系统安全存储不可用，请先解锁系统钥匙串。不会写入本地密钥文件。');
    }
  }

  encrypt(plainText?: string): string | undefined {
    if (this.status().locked) throw new Error('应用已锁定。');
    if (!plainText) return plainText;
    this.requireSystem();
    return prefix + this.storage.encryptString(plainText).toString('base64');
  }

  decrypt(cipherText?: string): string | undefined {
    if (this.status().locked) throw new Error('应用已锁定。');
    return this.decryptSystem(cipherText);
  }

  private decryptSystem(cipherText?: string) {
    if (cipherText === undefined || cipherText === '') return cipherText;
    if (!cipherText.startsWith(prefix)) throw new Error('不支持的凭据格式。');
    this.requireSystem();
    return this.storage.decryptString(bytes(cipherText.slice(prefix.length)));
  }

  status(): SecurityStatus {
    return {
      locked: !!this.header && !this.key,
      enabled: !!this.header?.salt,
      idleMinutes: this.header?.idleMinutes ?? 15,
      confirmProduction: this.header?.confirmProduction ?? true,
      backend: this.storage.webServiceKey ? 'Web 工作台服务密钥' :
        process.platform === 'win32' ? 'Windows DPAPI' :
        process.platform === 'darwin' ? 'macOS 钥匙串' : 'Linux 系统密钥环',
    };
  }

  /** Inspect only the envelope. No application state or background services before unlock. */
  prepare(directory: string) {
    this.requireSystem();
    const file = join(directory, 'nexusdb-store.json');
    if (!existsSync(file)) return;
    const { header } = readEnvelope(readFileSync(file, 'utf8'));
    this.header = header;
    if (!header.salt) this.key = bytes(this.decryptSystem(header.wrappedKey)!, 32);
  }

  lock() {
    if (!this.header?.salt) throw new Error('请先设置应用锁。');
    this.key?.fill(0);
    this.key = undefined;
  }

  private async recover(password: string) {
    const h = this.header;
    if (!h?.salt) throw new Error('未启用应用锁。');
    const wrapped = this.decryptSystem(h.wrappedKey)!;
    const derived = await passwordKey(password, h.salt);
    try {
      const key = unseal(derived, wrapped, keyContext);
      if (key.length !== 32) throw new Error(invalid);
      return key;
    } catch { throw new Error('主密码不正确或密钥已损坏。'); }
    finally { derived.fill(0); }
  }

  async unlock(password: string) {
    if (!this.status().locked) throw new Error('保险箱未锁定。');
    this.key = await this.recover(password);
  }

  async verify(current: string) {
    if (!this.key) throw new Error('应用已锁定。');
    if (!this.header?.salt) return;
    const key = await this.recover(current);
    try {
      if (!this.key || !timingSafeEqual(this.key, key)) throw new Error('主密码验证失败。');
    } finally { key.fill(0); }
  }

  async configure(current: string, next: string | null, idleMinutes: number, confirmProduction: boolean, persist: () => void) {
    if (!LOCK_MINUTES.some(v => v === idleMinutes) || typeof confirmProduction !== 'boolean' ||
        (next !== null && typeof next !== 'string')) throw new Error('安全设置无效。');
    const previous = this.header;
    const key = this.key;
    if (!previous || !key) throw new Error('请先解锁工作空间。');
    await this.verify(current);
    const header = { ...previous, idleMinutes, confirmProduction };
    const replacement = next === null ? key : randomBytes(32);
    try {
      if (next !== null) {
        header.salt = next ? randomBytes(16).toString('base64') : null;
        const derived = header.salt ? await passwordKey(next, header.salt) : null;
        try {
          header.wrappedKey = this.encrypt(derived
            ? seal(derived, replacement, keyContext) : replacement.toString('base64'))!;
        } finally { derived?.fill(0); }
      }
      if (this.key !== key || previous !== this.header) throw new Error('安全状态已变化，请重试。');
      this.header = header;
      this.key = replacement;
      try { persist(); } catch (err) {
        this.header = previous;
        this.key = key;
        throw err;
      }
      if (replacement !== key) key.fill(0);
    } finally {
      if (this.key !== replacement) replacement.fill(0);
    }
  }

  sealWorkspace(plainText: string): string {
    this.requireSystem();
    if (!this.header) {
      const key = randomBytes(32);
      this.header = { version: 2, wrappedKey: this.encrypt(key.toString('base64'))!, salt: null,
        idleMinutes: 15, confirmProduction: true };
      this.key = key;
    }
    if (!this.key) throw new Error('应用已锁定。');
    const payload = seal(this.key, Buffer.from(plainText), JSON.stringify(this.header));
    return JSON.stringify({ ...this.header, payload });
  }

  openWorkspace(raw: string): string {
    this.requireSystem();
    const { header, payload } = readEnvelope(raw);
    if (!this.header && !header.salt) {
      this.key = bytes(this.decryptSystem(header.wrappedKey)!, 32);
      this.header = header;
    }
    if (!this.key || JSON.stringify(this.header) !== JSON.stringify(header)) throw new Error(invalid);
    return unseal(this.key, payload, JSON.stringify(header)).toString('utf8');
  }
}

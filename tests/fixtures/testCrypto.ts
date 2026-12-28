import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { CryptoStore } from '../../src/main/security/cryptoStore';

// Test-only OS storage stand-in. No keys on disk or in desktop builds.
const keys = new Map<string, Buffer>();
export function testCrypto(directory: string) {
  const key = keys.get(directory) ?? randomBytes(32);
  keys.set(directory, key);
  return new CryptoStore({
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString(text: string) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      return Buffer.concat([iv, cipher.update(text), cipher.final(), cipher.getAuthTag()]);
    },
    decryptString(data: Buffer) {
      const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
      cipher.setAuthTag(data.subarray(-16));
      return Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]).toString();
    },
  });
}

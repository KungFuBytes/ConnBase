import { createPublicKey, verify } from 'node:crypto';
import type { DesktopRelease, UpdateChannel, UpdateTarget } from '../../shared/types/updates';
import { isToolVersion } from '../../shared/utils/toolVersion';
import trust from './trust.json';

export function valid(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function exact(value: unknown, fields: string): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).sort().join(' ') === fields.split(' ').sort().join(' ');
}

function bytes(value: unknown, max: number) {
  valid(typeof value === 'string' && value.length > 0 && value.length <= max, '更新签名或清单格式无效');
  const buffer = Buffer.from(value, 'base64');
  valid(buffer.toString('base64') === value, '更新签名或清单编码无效');
  return buffer;
}

export function verifiedRelease(envelope: unknown, target: UpdateTarget, channel: UpdateChannel,
  publicKey = trust.publicKey): DesktopRelease {
  valid(exact(envelope, 'payload signature'), '缺少签名更新清单');
  const payload = bytes(envelope.payload, 65536);
  const signature = bytes(envelope.signature, 88);
  const key = createPublicKey({ key: bytes(publicKey, 128), type: 'spki', format: 'der' });
  valid(key.asymmetricKeyType === 'ed25519' && signature.length === 64 &&
    verify(null, payload, key, signature), '更新签名校验失败，已拒绝此版本');
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload));
  valid(exact(data, 'version channel platform arch variant policy notes size sha256 urls'), '更新清单字段不正确');
  const { version, platform, arch, variant, policy, notes, size, sha256, urls } = data;
  valid(isToolVersion(version) && !version.includes('+') &&
    data.channel === (version.includes('-') ? 'beta' : 'stable') &&
    (channel === 'beta' || data.channel === 'stable'), '更新版本与渠道不匹配');
  valid(platform === target.platform && arch === target.arch && variant === target.variant, '更新包与本机平台不匹配');
  valid((policy === 'normal' || policy === 'recommended' || policy === 'required') &&
    typeof notes === 'string' && notes.trim() && notes.length <= 4000 &&
    typeof size === 'number' && Number.isSafeInteger(size) && size > 0 && size <= 2147483648 &&
    typeof sha256 === 'string' && /^[a-f0-9]{64}$/.test(sha256), '更新说明、策略、大小或摘要无效');
  valid(Array.isArray(urls) && urls.length >= 1 && urls.length <= 2 && new Set(urls).size === urls.length,
    '更新下载地址无效');
  const suffix = platform === 'win32' ? 'exe' : target.variant;
  const prefix = trust.edition === 'market' ? 'ConnBase-Market-' : 'ConnBase-';
  const format = platform === 'win32' ? (variant === 'setup' ? 'Setup' : 'Portable') : variant;
  const name = prefix + format + '-' + version + '-' + arch + '.' + suffix;
  const allowed = [trust.github, trust.gitee].map(prefix => prefix + 'v' + version + '/' + name);
  valid(urls.every(url => allowed.includes(url)), '安装包来源与发布仓库不一致');
  return { ...target, version, channel: data.channel as UpdateChannel, policy, notes, size, sha256, urls };
}

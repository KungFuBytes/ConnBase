import { randomUUID } from 'node:crypto';
import type { DesktopRelease, UpdateChannel, UpdateTarget } from '../../shared/types/updates';
import { isToolVersion, newer } from '../../shared/utils/toolVersion';
import { valid, verifiedRelease } from './release';
import trust from './trust.json';

const sources = [
  { api: 'https://api.github.com/repos/KungFuBytes/ConnBase/releases?per_page=100', origin: trust.github },
  { api: 'https://gitee.com/api/v5/repos/chaolemen/connbase/releases?per_page=100', origin: trust.gitee },
];
const allowed = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com',
  'gitee.com', 'foruda.gitee.com']);

export async function asset(url: string, signal: AbortSignal) {
  for (let i = 0; i < 5; i++) {
    const location = new URL(url);
    valid(location.protocol === 'https:' && !location.port && !location.username && !location.password &&
      allowed.has(location.hostname), '更新地址不受信任');
    const reply = await fetch(location, { signal, redirect: 'manual', credentials: 'omit' });
    if (reply.status === 200) return reply;
    await reply.body?.cancel();
    const redirect = reply.headers.get('location');
    valid(redirect && [301,302,303,307,308].includes(reply.status), '更新文件暂时不可用');
    url = new URL(redirect, location).href;
  }
  throw new Error('更新地址重定向过多');
}

export async function json(response: Response, limit = 98304) {
  const reader = response.body?.getReader();
  valid(reader && response.status === 200, '更新服务暂时不可用');
  let length = 0;
  const chunks: Buffer[] = [];
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      valid(length <= limit, '更新服务响应过大');
      chunks.push(Buffer.from(chunk.value));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally { await reader.cancel().catch(() => {}); }
}

export type UpdateEvent = 'check' | 'download' | 'install' | 'success';
export function checkServiceOrigin(origin: string) {
  valid(!origin || /^https:\/\/[a-z0-9.-]+(?::\d{1,5})?(?:\/[a-z0-9_-]+)*$/i.test(origin), '更新服务地址无效');
}

export class UpdateSource {
  constructor(readonly origin: string) { checkServiceOrigin(origin); }

  async latest(target: UpdateTarget, channel: UpdateChannel, abort: AbortSignal): Promise<DesktopRelease | undefined> {
    const deadline = () => AbortSignal.any([abort, AbortSignal.timeout(15000)]);
    if (this.origin) {
      const query = new URLSearchParams({ ...target, channel });
      const result = await json(await fetch(this.origin + '/api/client/releases/latest?' + query,
        { redirect: 'error', signal: deadline(), credentials: 'omit' }));
      valid(result?.code === 10000 && 'data' in result, '未收到有效的版本信息');
      return result.data === null ? undefined : verifiedRelease(result.data, target, channel);
    }

    const file = ['ConnBase', target.platform, target.arch, target.variant].join('-') + '.update.json';
    let envelope: unknown;
    let expected = '';
    for (const source of sources) {
      try {
        const rows = await json(await fetch(source.api, { redirect: 'error', signal: deadline() }), 4194304);
        valid(Array.isArray(rows), '无法读取发布列表');
        expected = '';
        for (const row of rows) {
          if (row?.draft || typeof row?.tag_name !== 'string' || !row.tag_name.startsWith('v')) continue;
          const version = row.tag_name.slice(1);
          if (!isToolVersion(version) || version.includes('+') || (channel === 'stable' && version.includes('-'))) continue;
          const files = Array.isArray(row.assets) ? row.assets : row.assets?.links;
          if (!Array.isArray(files) || !files.some(f => f?.name === file)) continue;
          if (!expected || newer(version, expected)) expected = version;
        }
        if (!expected) return undefined;
        envelope = await json(await asset(source.origin + 'v' + expected + '/' + file, deadline()));
        break;
      } catch {
        abort.throwIfAborted();
        if (source === sources[sources.length - 1]) throw new Error('无法获取发布清单，请检查网络后重试');
      }
    }
    const release = verifiedRelease(envelope, target, channel);
    valid(release.version === expected, '更新签名与发布标签不一致');
    return release;
  }

  async report(event: UpdateEvent, target: UpdateTarget, channel: UpdateChannel, version: string,
    targetVersion: string, key: string = randomUUID()) {
    if (!this.origin) return;
    const response = await fetch(this.origin + '/api/client/events', {
      method: 'POST', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify({ event, ...target, channel, version, targetVersion }),
    });
    valid((await json(response)).code === 10000, '更新统计未送达');
  }
}

import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, unlink, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { DesktopRelease } from '../../shared/types/updates';
import { asset } from './source';
import { valid } from './release';

const mismatch = '安装包大小或 SHA-256 校验失败，请重新下载';

export async function verifyFile(file: string, release: DesktopRelease) {
  const info = await lstat(file);
  valid(info.isFile() && info.size === release.size, mismatch);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  valid(hash.digest('hex') === release.sha256, mismatch);
}

export async function downloadFile(directory: string, release: DesktopRelease,
  signal: AbortSignal, progress: (bytes: number) => void) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, release.urls[0].split('/').pop()!);
  // Cache names are not proof that a download was previously verified.
  try {
    await verifyFile(file, release);
    return file;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      valid((await lstat(file)).isFile(), '更新目录中存在异常文件');
      // Preserve damaged files for inspection, never replace unreadable data.
      if (!(error instanceof Error) || error.message !== mismatch) throw new Error('无法读取缓存，请检查磁盘权限');
      await rename(file, file + '.' + randomUUID() + '.invalid');
    }
  }
  for (const url of release.urls) {
    const part = join(directory, randomUUID() + '.part');
    try {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(15 * 60 * 1000)]);
      const reply = await asset(url, deadline);
      const length = reply.headers.get('content-length');
      if (!reply.body || (length !== null && Number(length) !== release.size)) {
        await reply.body?.cancel();
        throw new Error(mismatch);
      }
      const hash = createHash('sha256');
      let received = 0;
      const meter = new Transform({
        transform(chunk, _, next) {
          received += chunk.length;
          if (received > release.size) return next(new Error(mismatch));
          hash.update(chunk);
          progress(received);
          next(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(reply.body as import('node:stream/web').ReadableStream),
        meter, createWriteStream(part, { flags: 'wx', mode: 0o600 }), { signal: deadline });
      valid(received === release.size && hash.digest('hex') === release.sha256, mismatch);
      signal.throwIfAborted();
      await rename(part, file);
      return file;
    } catch (error) {
      await unlink(part).catch(() => {});
      signal.throwIfAborted();
      if (url === release.urls.at(-1)) {
        throw new Error(error instanceof Error && error.message === mismatch ? mismatch : '下载失败，请检查网络和磁盘空间后重试');
      }
      progress(0);
    }
  }
  throw new Error('没有可用的下载地址');
}

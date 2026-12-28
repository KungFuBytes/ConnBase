import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildToolPackage } from '../src/main/tools/buildPackage';
import { inspectToolPackage } from '../src/main/tools/localTools';

const sample = readFileSync(join(process.cwd(), 'examples', 'orders-delete.json'));
const tool = JSON.parse(sample.toString('utf8'));

describe('本机生成 .cbp', () => {
  it('生成确定性 ZIP STORE，只包含原始清单及对应的 SHA-256 摘要', () => {
    const manifest = Buffer.from('\uFEFF' + JSON.stringify(tool, null, 2).replaceAll('\n', '\r\n') + '\r\n');
    const original = Buffer.from(manifest);
    const content = buildToolPackage(manifest);
    expect(manifest).toEqual(original);
    manifest.fill(0);
    expect(content).toEqual(buildToolPackage(original));
    expect(inspectToolPackage(content)).toMatchObject({ id: tool.id, filter: tool.extension.runtime.filter, name: tool.name });

    let offset = 0;
    function readEntry(filename: string) {
      expect(content.readUInt32LE(offset)).toBe(0x04034b50);
      expect(content.readUInt16LE(offset + 8)).toBe(0);
      const size = content.readUInt32LE(offset + 18);
      expect(content.readUInt32LE(offset + 22)).toBe(size);
      const nameLength = content.readUInt16LE(offset + 26);
      const extraLength = content.readUInt16LE(offset + 28);
      const nameStart = offset + 30;
      expect(content.toString('utf8', nameStart, nameStart + nameLength)).toBe(filename);
      const start = nameStart + nameLength + extraLength;
      offset = start + size;
      return content.subarray(start, offset);
    }
    expect(readEntry('manifest.json')).toEqual(original);
    expect(JSON.parse(readEntry('checksums.json').toString())).toEqual({
      'manifest.json': createHash('sha256').update(original).digest('hex'),
    });
    expect(content.readUInt32LE(offset)).toBe(0x02014b50);
    const end = content.length - 22;
    expect(content.readUInt32LE(end)).toBe(0x06054b50);
    expect(content.readUInt16LE(end + 10)).toBe(2);
    expect(content.readUInt32LE(end + 16)).toBe(offset);
  });

  it('大小按字节计算，64 KiB 边界清单可安装', () => {
    const maximum = Buffer.alloc(64 * 1024, 0x20);
    sample.copy(maximum);
    expect(inspectToolPackage(buildToolPackage(maximum)).id).toBe(tool.id);
    expect(() => buildToolPackage(Buffer.concat([maximum, Buffer.from(' ')]))).toThrow(/64 KB/);
    expect(() => buildToolPackage(Buffer.alloc(0))).toThrow(/非空/);
  });

  it('拒绝非法 UTF-8 与 JSON，错误中不泄露清单内容', () => {
    const invalid = Buffer.from(JSON.stringify({ ...tool, name: '?' }));
    invalid[invalid.indexOf('?')] = 0xff;
    expect(() => buildToolPackage(invalid)).toThrow(/UTF-8/);
    expect(() => buildToolPackage(Buffer.from('{"private-data":'))).toThrow(/^manifest\.json 需要是有效的 UTF-8 JSON 对象$/);
  });

  it.each([
    { runtime: { type: 'node', entry: 'index.mjs' } },
    { permissions: ['connector:write:mysql'] },
    { extension: { ...tool.extension, runtime: { type: 'binlog-filter', filter: { sql: 'DELETE FROM orders' } } } },
    { market: { releaseId: '1' } },
    { targets: ['redis'] },
  ])('遵循插件清单规则并拒绝不支持的配置 %j', patch => {
    expect(() => buildToolPackage(Buffer.from(JSON.stringify({ ...tool, ...patch })))).toThrow();
  });
});

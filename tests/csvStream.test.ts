import { createHash } from 'node:crypto';
import { mkdtemp, open, rename, rm, truncate, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ImportPreview } from '../src/shared/types/workspace';
import { CsvInputError, scanCsv } from '../plugins/workbenches/data/src/main/io/csvStream';

let folder: string, path: string;
const signal = new AbortController().signal;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'cb-csv-'));
  path = join(folder, 'private-source.csv');
});
afterEach(async () => { await rm(folder, { recursive: true, force: true }); });

describe('streamed CSV import', () => {
  it('streams past the ordinary 32 MiB import limit with bounded visits', async () => {
    const row = 'x'.repeat(256 * 1024) + '\n';
    const file = await open(path, 'w');
    try {
      await file.writeFile('text\n');
      for (let i = 0; i < 129; i++) await file.writeFile(row);
    } finally { await file.close(); }
    let visited = 0;
    const summary = await scanCsv(path, signal, async batch => {
      expect(batch.length).toBeLessThanOrEqual(4);
      visited += batch.length;
    });
    expect(visited).toBe(129);
    expect(summary).toMatchObject({ total: 129, bytes: 5 + row.length * 129 });
  });

  it('handles doubled quotes and CRLF split between blocks without adding a phantom row', async () => {
    const start = 'value\n"';
    const left = 'x'.repeat(65535 - start.length);
    const right = 'y'.repeat(65533);
    // The escaped quote spans offsets 65535/65536. The CRLF spans 131071/131072.
    await writeFile(path, start + left + '""' + right + '"\r\n""\n');
    const rows: ImportPreview['sample'] = [];
    await scanCsv(path, signal, async batch => { rows.push(...batch); });
    expect(rows).toEqual([
      { position: 2, values: { value: left + '"' + right } },
      { position: 3, values: { value: '' } },
    ]);
  });

  it('refuses size, modification time or file identity changes during the visitor', async () => {
    const csv = 'id\n1\n';
    const stable = new Date('2025-01-01T00:00:00Z');
    const replace = async () => {
      await rename(path, join(folder, 'old.csv'));
      await writeFile(path, csv);
      await utimes(path, stable, stable);
    };
    for (const mutate of [() => writeFile(path, csv + '2\n'), () => utimes(path, stable, new Date()), replace]) {
      await writeFile(path, csv);
      await utimes(path, stable, stable);
      await expect(scanCsv(path, signal, mutate)).rejects.toThrow(/文件.*变化/);
    }
  });

  it('refuses missing files, directories and an oversized logical file without exposing paths', async () => {
    for (const input of [path, folder]) {
      const failure = await scanCsv(input, signal, async () => {}).catch(error => error);
      expect(failure).toBeInstanceOf(CsvInputError);
      expect(failure.message).not.toMatch(/private-source|cb-csv-|ENOENT|EISDIR/);
    }
    await writeFile(path, '\0');
    // Extend only the file's logical length. No large fixture or in-memory string is needed.
    await truncate(path, 1024 ** 3 + 1);
    await expect(scanCsv(path, signal, async () => {})).rejects.toThrow(/1 GiB/);
  });

  it('honors cancellation and guard failure even while the final visitor is pending', async () => {
    const reason = new Error('stop');
    await expect(scanCsv(path, AbortSignal.abort(reason), async () => {})).rejects.toBe(reason);
    await writeFile(path, 'id\n' + '1\n'.repeat(129));
    const stop = new AbortController();
    let count = 0;
    await expect(scanCsv(path, stop.signal, async batch => {
      count += batch.length;
      stop.abort(reason);
    })).rejects.toBe(reason);
    expect(count).toBe(128);
    await writeFile(path, 'id\nlast');
    let current = true;
    await expect(scanCsv(path, signal, async () => { current = false; }, () => {
      if (!current) throw reason;
    })).rejects.toBe(reason);
    await expect(scanCsv(path, signal, async () => { throw reason; })).rejects.toBe(reason);
  });

  it('awaits each batch and caps both row count and raw bytes', async () => {
    const big = 'x'.repeat(210 * 1024);
    await writeFile(path, 'id,__proto__\n' + '1,ok\n'.repeat(256) + ('2,' + big + '\n').repeat(10));
    const batches: number[] = [];
    let active = false;
    let next = 2;
    const summary = await scanCsv(path, signal, async (batch, fields) => {
      expect(active).toBe(false);
      active = true;
      await new Promise<void>(resolve => setImmediate(resolve));
      batches.push(batch.length);
      expect(batch.length).toBeGreaterThan(0);
      expect(batch.length).toBeLessThanOrEqual(128);
      let bytes = 0;
      for (const { position, values } of batch) {
        expect(position).toBe(next++);
        expect(Object.hasOwn(values, '__proto__')).toBe(true);
        bytes += Buffer.byteLength(String(values.__proto__)) + 3;
      }
      expect(bytes).toBeLessThanOrEqual(1024 * 1024);
      expect(fields).toEqual(['id', '__proto__']);
      active = false;
    });
    expect(active).toBe(false);
    expect(summary.total).toBe(266);
    expect(batches).toEqual([128, 128, 4, 4, 2]);
  });

  it('bounds column counts and raw record bytes even without a closing quote or newline', async () => {
    const header = Array.from({ length: 256 }, (_, i) => 'c' + i).join(',');
    const full = '😀'.repeat(65536);
    await writeFile(path, header + '\n');
    expect(await scanCsv(path, signal, async () => { throw Error('unexpected batch'); })).toMatchObject({ total: 0 });
    await writeFile(path, 'a\n' + full + '\r\n');
    const sizes: number[] = [];
    await scanCsv(path, signal, async batch => { sizes.push(Buffer.byteLength(String(batch[0].values.a))); });
    expect(sizes).toEqual([256 * 1024]);
    await writeFile(path, header + ',overflow\n');
    await expect(scanCsv(path, signal, async () => {})).rejects.toThrow(/第 1 行.*256/);
    for (const record of [full + 'x', '"' + full + '"', '"' + full, ','.repeat(257)]) {
      await writeFile(path, 'a\n' + record);
      await expect(scanCsv(path, signal, async () => {})).rejects.toThrow(/第 2 行.*256/);
    }
  });

  it('reports only the starting physical line for invalid rows after quoted line breaks', async () => {
    const prefix = 'name,note\r\nok,"line\nend"\r\n';
    const badRecord = 'secret,"line\r\nend';
    const invalid: [string | Buffer, number][] = [
      ['', 1], ['\uFEFF', 1], ['name, \n', 1], ['secret,"secret"\n', 1],
      ['a,b\n1,secret,extra', 2], ['a,b\n\n', 2], ['a,b\nsec"ret,b\n', 2],
      [prefix + badRecord, 4], [prefix + badRecord + '" ,bad', 4],
      [prefix + badRecord + '",extra\n', 4], [prefix + 'secret,ok\r', 4],
      [prefix + 'secret,ok\rnext', 4], [prefix + 'secret,\0', 4],
      [Buffer.concat([Buffer.from(prefix + badRecord), Buffer.from([0xff, 34, 10])]), 4],
      [Buffer.concat([Buffer.from(prefix + 'secret,'), Buffer.from([0xe4, 0xb8])]), 4],
    ];
    for (const [input, line] of invalid) {
      await writeFile(path, input);
      const failure = await scanCsv(path, signal, async () => {}).catch(error => error);
      expect(failure).toBeInstanceOf(CsvInputError);
      expect(failure.message).toContain('第 ' + line + ' 行');
      expect(failure.message).not.toMatch(/secret|private-source|cb-csv-/);
    }
  });

  it('preserves UTF-8, physical line numbers and quoted bytes across block boundaries', async () => {
    const header = '\uFEFF"编号",note\r\n';
    const padding = 'a'.repeat(65535 - Buffer.byteLength(header + '001,"'));
    const csv = header + '001,"' + padding + '中,\r\nb""c\n😀"\r\n002,\uFEFFvalue';
    await writeFile(path, csv);
    const fields = ['编号', 'note'];
    const rows: ImportPreview['sample'] = [];
    const summary = await scanCsv(path, signal, async (batch, names) => {
      expect(names).toEqual(fields);
      rows.push(...batch);
    });
    expect(summary).toEqual({
      digest: createHash('sha256').update(csv).digest('hex'), fields, bytes: Buffer.byteLength(csv), total: 2,
    });
    expect(rows).toEqual([
      { position: 2, values: { 编号: '001', note: padding + '中,\r\nb"c\n😀' } },
      { position: 5, values: { 编号: '002', note: '\uFEFFvalue' } },
    ]);
  });
});

// Run from the project root. Each measured format gets a clean V8 process and an in-memory SQLite database.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { createReadStream } from 'node:fs';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const count = 200_000;
const formats = ['json', 'csv', 'sql'];
const mib = bytes => Number((bytes / 2 ** 20).toFixed(2));
const millis = start => Math.round(performance.now() - start);
const table = { connectionId: 'isolated', dbType: 'sqlite', database: 'memory', tableOrCollection: 'entries' };
const csvHeader = '\uFEFFtenant,seq,bucket,code,note\r\n';
const insert = 'INSERT INTO "entries" ("tenant", "seq", "bucket", "code", "note") VALUES ';

async function seed(db) {
  const run = async sql => {
    const result = await db.executeQuery(sql);
    assert.equal(result.hasError, false, result.results.find(r => r.error)?.error);
    return result.results.at(-1).rows;
  };
  // Reverse insertion order, duplicate sequence numbers across tenants and a non-unique sort key.
  await run(`CREATE TABLE entries (
    tenant INTEGER NOT NULL, seq INTEGER NOT NULL, bucket INTEGER NOT NULL,
    code TEXT NOT NULL, note TEXT, PRIMARY KEY(tenant, seq)
  )`);
  await run(`WITH RECURSIVE ids(n) AS (
      SELECT ${count} UNION ALL SELECT n-1 FROM ids WHERE n>1
    ) INSERT INTO entries
    SELECT (n-1)/50000+1, (n-1)%50000+1, (n-1)%8, printf('%08d',n),
      CASE WHEN n%9=0 THEN NULL ELSE '中文,"O''Neil"' END
    FROM ids`);
  assert.deepEqual(await run('SELECT COUNT(*) AS n FROM entries'), [{ n: count }]);
  return (await run('PRAGMA page_size'))[0].page_size * (await run('PRAGMA page_count'))[0].page_count;
}

function expectedRow(index, order) {
  // Calculate from the ordinal alone, independently of the exported stream.
  let n = index + 1;
  if (order === 'bucket') n = (7 - Math.floor(index / 25000)) + (index % 25000) * 8 + 1;
  if (order === 'subset') n = 50000 + 260 - index;
  return {
    tenant: Math.floor((n - 1) / 50000) + 1, seq: (n - 1) % 50000 + 1, bucket: (n - 1) % 8,
    code: String(n).padStart(8, '0'), note: n % 9 === 0 ? null : '中文,"O\'Neil"',
  };
}

// The known fixture contains no braces in values and no embedded line breaks.
// Check one record at a time. A missing terminator cannot cause unbounded accumulation.
async function verify(file, format, order, total) {
  const json = format === 'json';
  let header = format === 'csv';
  let rows = 0;
  let tail = '';
  for await (const chunk of createReadStream(file, { encoding: 'utf8', highWaterMark: 64 * 1024 })) {
    const data = tail + chunk;
    let start = 0;
    for (;;) {
      const end = data.indexOf(json ? '}' : '\n', start);
      if (end < 0) break;
      const record = data.slice(start, end + 1);
      start = end + 1;
      if (header) {
        assert.equal(record, csvHeader);
        header = false;
        continue;
      }
      const row = expectedRow(rows, order);
      const { tenant, seq, bucket, code, note } = row;
      if (json) {
        assert.equal(record[0], rows ? ',' : '[');
        assert.deepEqual(JSON.parse(record.slice(1)), row);
      } else if (format === 'csv') {
        const literal = note === null ? '' : '"中文,""O\'Neil"""';
        assert.equal(record, [tenant, seq, bucket, code, literal].join(',') + '\r\n');
      } else {
        const literal = note === null ? 'NULL' : "'中文,\"O''Neil\"'";
        assert.equal(record, insert + '(' + [tenant, seq, bucket, "'" + code + "'", literal].join(', ') + ');\n');
      }
      rows++;
    }
    tail = data.slice(start);
    assert.ok(tail.length < 1024, 'Missing record terminator');
  }
  assert.equal(tail, json ? ']\n' : '');
  assert.equal(rows, total);
}

async function measure(main, format) {
  assert.ok(formats.includes(format));
  const { SqliteAdapter, IoJobs, exportDatasetToFile } = createRequire(import.meta.url)(main);
  const db = new SqliteAdapter({ filePath: ':memory:' });
  const registry = { getSqlAdapter: () => db, getSession: () => ({ config: { type: 'sqlite' } }) };
  const jobs = new IoJobs();
  const file = join(dirname(main), 'result.' + format);
  const request = format === 'csv'
    ? { ...table, format, scope: 'matching', filter: {
      whereClause: 'tenant >= 1', sortColumn: 'bucket', sortDirection: 'DESC', totalRows: count,
    } }
    : { ...table, format, scope: 'table' };

  async function execute(req, observe) {
    const id = randomUUID();
    let written = 0, batches = 0;
    const owner = Object.assign(new EventEmitter(), { isDestroyed: () => false, send(channel, event) {
      assert.equal(channel, 'io:progress');
      assert.equal(event.requestId, id);
      assert.equal(event.phase, 'export');
      const delta = event.rows - written;
      assert.ok(delta >= 1 && delta <= 128);
      assert.equal(event.total, req.filter?.totalRows);
      written = event.rows;
      observe(++batches, written, () => jobs.cancel(owner, id));
    } });
    try {
      const result = await jobs.run(owner, id, job => exportDatasetToFile(file, req, registry, job));
      assert.equal(written, result.rowCount);
      return { written, batches };
    } finally {
      assert.deepEqual(owner.eventNames(), []);
    }
  }

  try {
    await db.connect();
    assert.equal(typeof db.capabilities['sql.stream-rows'], 'function');
    global.gc();
    const empty = process.memoryUsage();
    const dbBytes = await seed(db);
    global.gc();
    const baseline = process.memoryUsage();
    let peakRss = baseline.rss, peakHeap = baseline.heapUsed;
    const sample = () => {
      const usage = process.memoryUsage();
      peakRss = Math.max(peakRss, usage.rss);
      peakHeap = Math.max(peakHeap, usage.heapUsed);
    };
    const monitor = setInterval(sample, 20);
    const started = performance.now();
    let report;
    try {
      const { written, batches } = await execute(request, sample);
      const exportMs = millis(started);
      sample();
      assert.equal(written, count);
      assert.equal(batches, Math.ceil(count / 128));
      report = {
        format, rows: written, batches, exportMs,
        dbMiB: mib(dbBytes), emptyRss: mib(empty.rss), readyRss: mib(baseline.rss),
        peakRss: mib(peakRss), extraRss: mib(peakRss - baseline.rss), extraHeap: mib(peakHeap - baseline.heapUsed),
      };
    } finally { clearInterval(monitor); }

    // Everything below runs after sampling and timing have ended.
    report.fileMiB = mib((await stat(file)).size);
    await verify(file, format, format === 'csv' ? 'bucket' : 'pk', count);
    const subset = { ...table, format, scope: 'matching', filter: {
      whereClause: 'tenant = 2 AND seq BETWEEN 2 AND 260', sortColumn: 'seq', sortDirection: 'DESC', totalRows: 259,
    } };
    assert.deepEqual(await execute(subset, () => {}), { written: 259, batches: 3 });
    await verify(file, format, 'subset', 259);
    let stopped = 0;
    await assert.rejects(execute(request, (batches, written, cancel) => {
      stopped = written;
      if (batches === 3) cancel();
    }), { name: 'AbortError' });
    assert.equal(stopped, 384);
    await verify(file, format, 'subset', 259);
    assert.ok(!(await readdir(dirname(main))).some(name => name.endsWith('.tmp')));
    return report;
  } finally { await db.disconnect(); }
}

async function run() {
  const { build } = await import('esbuild');
  const root = await mkdtemp(join(tmpdir(), 'connbase-stream-export-'));
  try {
    const main = join(root, 'export.cjs');
    await build({
      stdin: { resolveDir: process.cwd(), contents: `
        export { exportDatasetToFile } from './src/main/io/importExport';
        export { IoJobs } from './src/main/io/jobs';
        export { SqliteAdapter } from './plugins/connectors/sqlite/adapter';
      ` },
      bundle: true, platform: 'node', outfile: main, loader: { '.wasm': 'dataurl' },
    });
    console.log('Node', process.version, process.platform, process.arch, '· memory and file sizes in MiB');
    for (const format of formats) {
      const child = fork(fileURLToPath(import.meta.url), ['--measure', format, main],
        { execArgv: ['--expose-gc'], windowsHide: true });
      let result;
      child.once('message', message => { result = message; });
      const [exitCode] = await once(child, 'exit');
      assert.equal(exitCode, 0, format + ' worker failed');
      assert.equal(result?.format, format);
      console.log(JSON.stringify(result));
    }
    console.log('PASS — 200,000 rows per format, order, exact values, 259 filtered rows and cancellation at 384');
  } finally { await rm(root, { recursive: true, force: true }); }
}

if (process.send && process.argv[2] === '--measure') {
  process.send(await measure(process.argv[4], process.argv[3]));
} else {
  await run();
}

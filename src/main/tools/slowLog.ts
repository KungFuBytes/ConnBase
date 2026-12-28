import { randomBytes } from 'node:crypto';
import { lstat, open } from 'node:fs/promises';
import type { SlowLogFormat, SlowLogGroup, SlowLogIssue, SlowLogReport, SlowLogRequest } from '../../shared/types/slowLog';
import { fingerprintSql } from './slowLogFingerprint';

const MiB = 1024 * 1024;
const maxLine = 256 * 1024;
class SlowLogError extends Error {}
function check(valid: unknown, message: string): asserts valid {
  if (!valid) throw new SlowLogError(message);
}

export function validateSlowLogRequest(value: unknown): asserts value is SlowLogRequest {
  const req = value as SlowLogRequest;
  check(req && typeof req === 'object' && Object.keys(req).length === 2 &&
    (req.format === 'mysql' || req.format === 'postgresql') && typeof req.requestId === 'string' &&
    /^[a-zA-Z0-9_-]{1,80}$/.test(req.requestId), '慢日志只接受格式与任务编号，请通过文件选择器打开。');
}

interface RecordStart {
  line: number;
  ms: number;
  lockMs?: number;
  sent?: number;
  examined?: number;
}

function millis(value: string, factor = 1) {
  if (!/^\d{1,12}(?:\.\d{1,9})?$/.test(value)) return NaN;
  const result = Number(value) * factor;
  return Number.isFinite(result) && result <= 1e12 ? result : NaN;
}

function metrics(line: string, n: number): RecordStart | undefined {
  const fields = /^#\s*Query_time:\s*(\S+)\s+Lock_time:\s*(\S+)\s+Rows_sent:\s*(\d+)\s+Rows_examined:\s*(\d+)(?:\s|$)/i.exec(line);
  if (!fields) return;
  const ms = millis(fields[1], 1000), lockMs = millis(fields[2], 1000);
  const sent = Number(fields[3]), examined = Number(fields[4]);
  if (!Number.isFinite(ms) || !Number.isFinite(lockMs) || !Number.isSafeInteger(sent) || !Number.isSafeInteger(examined)) return;
  return { line: n, ms, lockMs, sent, examined };
}

// A MySQL FILE entry ends at an unquoted semicolon. A line starting with
// "# Query_time" can still be part of the SQL. Scan each line only once.
class MysqlBoundary {
  private quote = '';
  private ended = false;
  get complete() { return this.ended && !this.quote; }

  scan(line: string) {
    for (let i = 0; i < line.length; i++) {
      const c = line[i], next = line[i+1];
      if (this.quote === '*/') {
        if (c === '*' && next === '/') { this.quote = ''; i++; }
      } else if (this.quote) {
        if (c === '\\' || (c === this.quote && next === this.quote)) i++;
        else if (c === this.quote) this.quote = '';
      } else if (c === '#' || (c === '-' && next === '-' && /\s/.test(line[i+2] ?? ' '))) {
        break;
      } else if (c === '/' && next === '*') {
        this.quote = '*/';
        i++;
      } else if (c === "'" || c === '"' || c === '`') this.quote = c;
      else if (c === ';') this.ended = true;
    }
  }
}

// Match the first server message field, never a LOG token inside e.g. DETAIL parameters.
const postgresField = /(?:^|\s)(LOG|DEBUG[1-5]?|INFO|NOTICE|WARNING|ERROR|FATAL|PANIC|DETAIL|HINT|QUERY|CONTEXT|LOCATION|STATEMENT|BACKTRACE):\s+/i;

function collector(format: SlowLogFormat, size: number) {
  const report: SlowLogReport = {
    format, size, count: 0, totalMs: 0, lines: 0, ignoredLines: 0, timingOnlyMs: 0, groups: [],
    issues: { encoding: 0, large: 0, metrics: 0, statement: 0, timing: 0, json: 0 }, examples: [],
  };
  const key = randomBytes(32);
  const groups = new Map<string, SlowLogGroup>();
  let current: RecordStart | undefined;
  let boundary: MysqlBoundary | undefined;
  let awaitingMetrics = 0;
  let sql: string[] = [];
  let length = 0;
  function issue(reason: SlowLogIssue, line = report.lines) {
    report.issues[reason]++;
    if (report.examples.length < 20) report.examples.push({ line, issue: reason });
  }
  function discard() { current = undefined; boundary = undefined; sql = []; length = 0; }
  function append(text: string) {
    length += text.length + 1;
    if (length > maxLine) {
      issue('large', current?.line);
      discard();
    } else {
      boundary?.scan(text);
      sql.push(text);
    }
  }
  function finish() {
    if (!current) return;
    const sample = current;
    const signature = fingerprintSql(sql.join('\n'), format, key);
    discard();
    if (!signature) { issue('statement', sample.line); return; }
    const { ms, line } = sample;
    const group: SlowLogGroup = groups.get(signature.fingerprint) ?? {
      ...signature, count: 0, totalMs: 0, maxMs: 0, firstLine: line, slowestLine: line,
    };
    if (ms > group.maxMs) { group.slowestLine = line; group.maxMs = ms; }
    group.count++;
    group.totalMs += ms;
    for (const field of ['sent','examined','lockMs'] as const) {
      const value = sample[field];
      if (value === undefined) continue;
      const sum = (group[field] ?? 0) + value;
      check(sum <= Number.MAX_SAFE_INTEGER, '统计值超过精确计数上限，请缩小慢日志范围。');
      group[field] = sum;
    }
    groups.set(signature.fingerprint, group);
    report.count++;
    report.totalMs += ms;
    check(groups.size <= 10000 && report.count <= 500000 && report.totalMs <= Number.MAX_SAFE_INTEGER,
      '超过 1 万种指纹、50 万条语句或累计耗时上限，请缩小慢日志范围。');
  }

  function mysql(text: string) {
    if (current && boundary && !boundary.complete) {
      append(text);
      return;
    }
    // FLUSH SLOW LOGS appends the server banner and column header to the current file.
    if ((!current || boundary?.complete) && text.includes(', Version: ') && text.includes('started with:')) {
      finish();
      report.ignoredLines++;
      return;
    }
    if (/^#\s*Time:/i.test(text)) {
      finish();
      if (awaitingMetrics) issue('metrics', awaitingMetrics);
      awaitingMetrics = report.lines;
      return;
    }
    if (/^#\s*User@Host:/i.test(text)) {
      finish();
      awaitingMetrics ||= report.lines;
      return;
    }
    if (/^#\s*Query_time\b/i.test(text)) {
      finish();
      awaitingMetrics = 0;
      current = metrics(text, report.lines);
      if (!current) issue('metrics');
      return;
    }
    if (!current) { report.ignoredLines++; return; }
    if (!sql.length && /^use\s/i.test(text) && text.trimEnd().endsWith(';')) return;
    boundary ??= new MysqlBoundary();
    if (!sql.length && /^SET timestamp=\d+(?:\.\d+)?;\s*$/i.test(text)) return;
    append(text);
  }

  function postgres(text: string) {
    if (text.startsWith('\t')) {
      if (current) append(text.slice(1));
      else report.ignoredLines++;
      return;
    }
    finish();
    const json = text.trimStart().startsWith('{');
    let message: string;
    if (json) {
      try {
        const row: unknown = JSON.parse(text);
        if (!row || typeof row !== 'object' || !('message' in row) || typeof row.message !== 'string') {
          issue('json'); return;
        }
        if ('error_severity' in row && row.error_severity !== 'LOG') { report.ignoredLines++; return; }
        message = row.message;
      } catch { issue('json'); return; }
    } else {
      const prefix = postgresField.exec(text);
      if (!prefix || prefix[1].toUpperCase() !== 'LOG') { report.ignoredLines++; return; }
      message = text.slice(prefix.index + prefix[0].length);
    }
    if (!/^duration:/i.test(message)) { report.ignoredLines++; return; }
    const duration = /^duration:\s*(\S+)\s+ms(?:\s+|$)/i.exec(message);
    const ms = duration && millis(duration[1]);
    if (!duration || ms === null || !Number.isFinite(ms)) { issue('metrics'); return; }
    const rest = message.slice(duration[0].length);
    if (/^(?:bind|parse)\b/i.test(rest)) { report.ignoredLines++; return; }
    const tag = /^(?:statement|execute\s+[^:\r\n]{1,256}):\s*/i.exec(rest);
    if (!tag) { report.timingOnlyMs += ms; issue('timing'); return; }
    current = { line: report.lines, ms };
    append(rest.slice(tag[0].length));
    if (json) finish();
  }

  return {
    line(text: string | undefined, failure?: SlowLogIssue, continuation = false) {
      report.lines++;
      if (text === undefined) {
        awaitingMetrics = 0;
        // A damaged physical line might belong to an unfinished multiline statement.
        if (current && (format === 'postgresql' ? !continuation : boundary?.complete)) finish();
        else discard();
        issue(failure ?? 'encoding');
      } else if (format === 'mysql') mysql(text);
      else postgres(text);
    },
    end() {
      finish();
      if (awaitingMetrics) issue('metrics', awaitingMetrics);
      report.groups = [...groups.values()].sort((a,b) => b.totalMs - a.totalMs);
      return report;
    },
  };
}

/** Native-picker paths only. Read at most one chunk plus the current line and statement. */
export async function readSlowLog(path: string, format: SlowLogFormat, active: () => void = () => {},
  progress: (read: number, size: number) => void = () => {}) {
  check((format === 'mysql' || format === 'postgresql') && !/^[\\/]{2}/.test(path), '请选择本地普通文件。');
  try {
    active();
    const before = await lstat(path, { bigint: true });
    check(before.isFile(), '请选择本地普通文件。');
    check(before.size > 0n && before.size <= BigInt(1024 * MiB), '文件为空或超过 1 GiB 读取上限。');
    const handle = await open(path, 'r');
    try {
      const original = await handle.stat({ bigint: true });
      const changed = '文件已变化，请选择轮换后不再写入的日志副本。';
      const same = (info: typeof original) => original.isFile() && info.isFile() && original.ino === info.ino &&
        original.size === info.size && original.mtimeNs === info.mtimeNs && original.birthtimeNs === info.birthtimeNs;
      check(same(before) && (before.dev === original.dev || (process.platform === 'win32' && before.dev === 0n)), changed);
      const size = Number(original.size);
      const decoder = new TextDecoder('utf-8', { fatal: true });
      const buffer = Buffer.alloc(maxLine);
      const line = Buffer.alloc(maxLine);
      const stats = collector(format, size);
      let offset = 0, used = 0, lastProgress = 0;
      function finishLine() {
        const continuation = used > 0 && line[0] === 9;
        if (used > maxLine) stats.line(undefined, 'large', continuation);
        else {
          let text: string | undefined;
          try { text = decoder.decode(line.subarray(0, used)).replace(/\r$/, ''); }
          catch { /* Count invalid UTF-8 without returning the offending bytes. */ }
          stats.line(text?.includes('\0') ? undefined : text, undefined, continuation);
        }
        used = 0;
      }
      while (offset < size) {
        active();
        const { bytesRead } = await handle.read(buffer, 0, Math.min(size - offset, buffer.length), offset);
        check(bytesRead > 0, changed);
        const chunk = buffer.subarray(0, bytesRead);
        let start = 0;
        while (start < bytesRead) {
          const end = chunk.indexOf(10, start);
          const until = end < 0 ? bytesRead : end;
          if (used + until - start <= maxLine) chunk.copy(line, used, start, until);
          used += until - start;
          if (end < 0) break;
          finishLine();
          start = end + 1;
        }
        offset += bytesRead;
        if (Date.now() - lastProgress >= 150 || offset === size) {
          progress(offset, size);
          lastProgress = Date.now();
        }
      }
      if (used) finishLine();
      const current = await handle.stat({ bigint: true });
      const after = await lstat(path, { bigint: true });
      check(same(current) && current.dev === original.dev && same(after) && after.dev === before.dev, changed);
      active();
      return stats.end();
    } finally { await handle.close(); }
  } catch (error) {
    active();
    if (error instanceof SlowLogError) throw error;
    throw Error('读取慢日志失败，请检查本地文件和读取权限。');
  }
}

import { lstat, open } from 'node:fs/promises';
import { basename } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { crc32 } from 'node:zlib';
import type { LocalBinlogPreview, LocalBinlogRow, RowImage } from '../../shared/types/localBinlog';
import { BinlogError, check, Cursor, readImage, readTable } from './binlogColumns';

const MAX_BYTES = 32 * 1024 * 1024;
const HEADER = 19;
const CRC_SIZE = 4;
const FORMAT = 15;
const XID = 16;
const TABLE_MAP = 19;
const WRITE = 30, UPDATE = 31, DELETE = 32;

function readFormat(data: Buffer) {
  const fields = new Cursor(data);
  check(fields.uint(2) === 4, '仅支持 Binlog v4');
  const version = fields.take(50).toString('latin1').split('\0')[0];
  check(/^8\.\d+\.\d+[\w.+-]*$/.test(version), '仅支持 MySQL 8 原始日志');
  fields.take(4);
  check(fields.uint() === HEADER, '不支持此事件头');
  const lengths = fields.take(fields.left - 1);
  check(lengths[TABLE_MAP - 1] === 8 && [WRITE,UPDATE,DELETE].every(event => lengths[event - 1] === 10),
    '不支持此表映射或行事件版本');
  check(fields.uint() === 1, '仅支持开启 CRC32 的日志');
  return version;
}

function queryType(input: Cursor) {
  input.take(8);
  const dbLength = input.uint();
  input.take(2);
  input.take(input.uint(2) + dbLength);
  check(input.uint() === 0);
  if (input.left === 5 && input.take(5).equals(Buffer.from('BEGIN'))) return 'BEGIN';
  return 'OTHER';
}

/** Decode rotated MySQL 8 files. No driver, network, plugin or external process is involved. */
export async function decodeBinlog(bytes: Buffer, file: string, ensureActive = () => {}) {
  check(bytes.length <= MAX_BYTES, '文件超过 32 MiB 预览上限');
  check(bytes.length > 4 && bytes.readUInt32LE() === 0x6e6962fe, '请选择完整、未加密的 MySQL 原始 Binlog 文件');
  const preview: LocalBinlogPreview = {
    file, size: bytes.length, version: '', events: 0, rowEvents: 0, missing: 0, otherQueries: 0, rows: [],
  };
  let position = 4;
  let cells = 0, textSize = 0, columns = 0;
  let start: number | undefined;
  let closed = false;
  const tables = new Map<number, ReturnType<typeof readTable>>();
  function count(image?: RowImage) {
    if (!image) return;
    cells += image.length;
    for (const field of image) {
      if (field === undefined) preview.missing++;
      if (field) textSize += field.length;
    }
    check(cells <= 120000 && textSize <= 8 * 1024 * 1024, '行镜像超出 12 万个单元格或 8 Mi 字符的预览上限');
  }
  try {
    while (position < bytes.length) {
      if (preview.events % 128 === 0) {
        await setImmediate();
        ensureActive();
      }
      check(!closed, '日志结束后还有额外数据');
      check(++preview.events <= 50000, '超过 5 万个事件预览上限');
      const header = new Cursor(bytes.subarray(position));
      const timestamp = header.uint(4);
      const type = header.uint();
      const serverId = header.uint(4);
      const size = header.uint(4);
      const endPosition = header.uint(4);
      const flags = header.uint(2);
      check(size >= HEADER + CRC_SIZE && endPosition === position + size && endPosition <= bytes.length,
        '事件长度或位置异常，文件可能已截断');
      check(position === 4 ? type === FORMAT : type !== FORMAT, '缺少开头的格式事件或文件被拼接');
      check(type !== FORMAT || !(flags & 1), '日志仍在写入或未正常关闭，请选择轮换后的文件');
      check(crc32(bytes.subarray(position, endPosition - CRC_SIZE)) === bytes.readUInt32LE(endPosition - CRC_SIZE),
        'CRC32 校验失败');
      const data = bytes.subarray(position + HEADER, endPosition - CRC_SIZE);
      const input = new Cursor(data);
      switch (type) {
        case FORMAT:
          preview.version = readFormat(data);
          break;
        case 2: // QUERY_EVENT. Never retain SQL text or infer affected rows from statements.
          check(start === undefined, '暂不支持事务中的语句事件');
          if (queryType(input) === 'BEGIN') start = preview.rows.length;
          else preview.otherQueries++;
          break;
        case TABLE_MAP: {
          check(start !== undefined, '表映射缺少事务起点');
          const table = readTable(input);
          columns += table.columns.length;
          check(columns <= 120000 && tables.size < 1024, '表映射超过预览上限');
          check(!tables.has(table.id), '语句内表映射重复');
          tables.set(table.id, table);
          break;
        }
        case WRITE: case UPDATE: case DELETE: {
          const table = tables.get(input.uint(6));
          check(start !== undefined && table, '缺少同一条语句的表映射');
          const rowFlags = input.uint(2);
          input.take(input.uint(2) - 2);
          const width = input.length();
          check(width === table.columns.length, '行事件与表映射列数不匹配');
          const included = input.take(Math.ceil(width / 8));
          const updated = type === UPDATE ? input.take(included.length) : included;
          const {database, table: name, columns, labels} = table;
          const operation = type === WRITE ? 'INSERT' : type === UPDATE ? 'UPDATE' : 'DELETE';
          let ordinal = 0;
          check(input.left > 0, '行事件为空');
          preview.rowEvents++;
          while (input.left) {
            if (preview.rows.length % 256 === 255) {
              await setImmediate();
              ensureActive();
            }
            check(preview.rows.length < 10000, '超过 1 万行预览上限');
            const row: LocalBinlogRow = {
              database, table: name, columns: labels, operation, position, endPosition,
              timestamp, serverId, ordinal: ++ordinal,
            };
            if (type !== WRITE) row.before = readImage(input, columns, included);
            if (type !== DELETE) row.after = readImage(input, columns, updated);
            count(row.before); count(row.after);
            preview.rows.push(row);
          }
          if (rowFlags & 1) tables.clear(); // STMT_END_F
          break;
        }
        case XID: {
          check(start !== undefined && !tables.size && input.left === 8, '事务或行事件未完整结束');
          const xid = input.take(8).readBigUInt64LE().toString();
          for (let i = start; i < preview.rows.length; i++) preview.rows[i].xid = xid;
          start = undefined;
          break;
        }
        case 3: case 4: // STOP, ROTATE
          closed = true;
          break;
        case 29: // ROWS_QUERY
          break;
        case 33: case 34: case 35: case 41: // GTID, ANONYMOUS_GTID, PREVIOUS_GTIDS, GTID_TAGGED
          check(start === undefined, '事务边界不完整');
          break;
        case 39: throw new BinlogError('暂不支持部分 JSON 行更新');
        case 40: throw new BinlogError('暂不支持压缩事务');
        default: throw new BinlogError('暂不支持事件类型 ' + type);
      }
      position = endPosition;
    }
    check(start === undefined && !tables.size, '事务未结束或日志已截断');
    check(closed, '未找到日志轮换或停止标志，请使用已正常关闭的完整文件');
  } catch (error) {
    if (error instanceof BinlogError) throw new BinlogError('位置 ' + position + ' · ' + error.message);
    throw error;
  }
  return preview;
}

/** Called with a native picker result only. Keep the path and raw bytes inside the host. */
export async function readLocalBinlog(path: string, ensureActive = () => {}) {
  check(!/^[\\/]{2}/.test(path), '请选择本地普通文件');
  try {
    const original = await lstat(path,{bigint:true});
    check(original.isFile(), '请选择本地普通文件');
    check(original.size <= BigInt(MAX_BYTES), '文件超过 32 MiB 预览上限');
    const handle = await open(path, 'r');
    try {
      const stat = await handle.stat({bigint:true});
      // Electron on Windows can report 0 for a path's volume id. Compare
      // path identity before and after reading, and device ids between handles.
      const same = (info:typeof stat) => info.isFile() && stat.isFile() && info.ino===stat.ino &&
        info.size===stat.size && info.mtimeNs===stat.mtimeNs && info.birthtimeNs===stat.birthtimeNs;
      check(same(original) && (original.dev===stat.dev || (process.platform==='win32' && original.dev===0n)),
        '文件在打开时发生变化');
      const bytes = Buffer.alloc(Number(stat.size));
      let offset = 0;
      while (offset < bytes.length) {
        ensureActive();
        const { bytesRead } = await handle.read(bytes, offset, Math.min(bytes.length - offset, 1024 * 1024));
        check(bytesRead > 0, '文件读取不完整');
        offset += bytesRead;
      }
      const current = await handle.stat({bigint:true});
      const after = await lstat(path,{bigint:true});
      check(same(current) && current.dev===stat.dev && same(after) && after.dev===original.dev, '文件在读取时发生变化');
      return await decodeBinlog(bytes, basename(path), ensureActive);
    } finally { await handle.close(); }
  } catch (error) {
    if (error instanceof BinlogError) throw error;
    throw new BinlogError('未能读取或处理本地日志，请核对文件、读取权限和工作区状态');
  }
}

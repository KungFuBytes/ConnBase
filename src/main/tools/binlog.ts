import {
  BINLOG_READER, type BinlogAccess, type BinlogReader, type BinlogRequest, type BinlogScanAccess,
  type BinlogScanRequest,
} from '../../../sdk/binlog';
import type { ConnectionRegistry } from '../drivers/registry';

type Check = () => Promise<void>;

function readerCapability(value: unknown): value is BinlogReader {
  const reader = value as Partial<BinlogReader> | undefined;
  return !!reader && typeof reader.list === 'function' && typeof reader.read === 'function'
    && typeof reader.scan === 'function';
}

/** Pin the exact connection across permission checks and every asynchronous driver call. */
async function withReader<T>(
  registry: ConnectionRegistry,
  id: string,
  check: Check | undefined,
  run: (reader: BinlogReader, access: BinlogAccess) => Promise<T>,
): Promise<T> {
  if (typeof id !== 'string' || !id.trim()) throw new Error('请选择连接。');
  const disconnected = '连接已断开或已切换，请重新连接后刷新日志列表。';
  const current = () => {
    try { return registry.getSession(id); }
    catch { return undefined; }
  };
  // Snapshot before checking permissions. Keep the session's existence private on revocation.
  const session = current();
  const driver = session?.driver;
  const adapter = session?.adapter;
  const reader = adapter?.capabilities?.[BINLOG_READER];
  if (check) await check();
  if (!session || !adapter || session.state.status !== 'connected') throw new Error(disconnected);
  // Both Binlog tool permissions are scoped to the mysql target in the manifest.
  const declared = () => driver?.driver === 'mysql' && driver.profile.capabilities.includes(BINLOG_READER);
  if (!declared() || !readerCapability(reader)) throw new Error('当前连接器不提供 MySQL Binlog 读取能力。');
  const assertCurrent = () => {
    const next = current();
    if (next !== session || next.state.status !== 'connected' || next.driver !== driver || !declared() || next.adapter !== adapter ||
        next.adapter.capabilities?.[BINLOG_READER] !== reader) throw new Error(disconnected);
  };
  const authorize = async () => {
    assertCurrent();
    if (check) await check();
    assertCurrent();
  };
  assertCurrent();
  const result = await run(reader, {assertCurrent, authorize});
  await authorize();
  return result;
}

export function listBinlogs(registry: ConnectionRegistry, id: string, check?: Check) {
  return withReader(registry, id, check, (reader, access) => reader.list(access));
}

export function readBinlog(registry: ConnectionRegistry, request: BinlogRequest, check?: Check) {
  return withReader(registry, request?.connectionId, check, (reader, access) => {
    const {file, position, limit} = request;
    return reader.read({file, position, limit}, access);
  });
}

export function scanBinlog(
  registry: ConnectionRegistry, request: BinlogScanRequest,
  check: Check, callbacks: Pick<BinlogScanAccess, 'matches' | 'progress' | 'signal'>,
) {
  return withReader(registry, request?.connectionId, check, (reader, access) => {
    const {file, position, limit, requestId, endPosition, maxEvents} = request;
    return reader.scan({file, position, limit, requestId, endPosition, maxEvents}, {...access, ...callbacks});
  });
}

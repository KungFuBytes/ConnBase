'use strict';

// Local MySQL protocol fixture for smoke tests. No data storage, SQL engine or upstream connection.
const mysql = require('mysql2');
const { once } = require('node:events');

const file = 'mysql-bin.000001';
const events = [
  [4, 'Format_desc', 124, 'Server ver: 8.0.36, Binlog ver: 4'],
  [124, 'Query', 195, 'BEGIN'],
  [195, 'Table_map', 249, 'table_id: 42 (shop.orders)'],
  [249, 'Write_rows', 314, 'table_id: 42 flags: STMT_END_F'],
  [314, 'Table_map', 368, 'table_id: 42 (shop.orders)'],
  [368, 'Update_rows', 456, 'table_id: 42 flags: STMT_END_F'],
  [456, 'Table_map', 510, 'table_id: 42 (shop.orders)'],
  [510, 'Delete_rows', 575, 'table_id: 42 flags: STMT_END_F'],
  [575, 'Xid', 606, 'COMMIT /* xid=47 */'],
];

function reply(conn, columns, rows) {
  conn.writeColumns(columns.map(name => ({
    catalog: 'def', schema: '', table: '', orgTable: '', name, orgName: name,
    characterSet: mysql.Charsets.UTF8MB4_GENERAL_CI, columnLength: 255,
    columnType: mysql.Types.VAR_STRING, flags: 0, decimals: 0,
  })));
  for (const row of rows) conn.writeTextRow(row);
  conn.writeEof(0, 2);
}

function handle(conn, query, beforeBinlog) {
  const sql = query.trim().replace(/;$/, '').replace(/\s+/g, ' ');
  // Give tests control over the two read-only Binlog commands without recording credentials.
  if (beforeBinlog && /^SHOW (?:BINARY LOGS|BINLOG EVENTS)\b/i.test(sql)) {
    const code = beforeBinlog(sql);
    if (code) return conn.writeError({ code, message: 'private-fixture-error' });
  }
  if (/^SELECT VERSION\(\) AS version$/i.test(sql)) {
    return reply(conn, ['version'], [['8.0.36-connbase-fixture']]);
  }
  if (/^SHOW DATABASES$/i.test(sql)) return reply(conn, ['Database'], [['shop']]);
  if (/^SELECT TABLE_NAME, TABLE_TYPE, TABLE_ROWS, TABLE_COMMENT FROM information_schema\.TABLES /i.test(sql)) {
    return reply(conn, ['TABLE_NAME', 'TABLE_TYPE', 'TABLE_ROWS', 'TABLE_COMMENT'],
      [['orders', 'BASE TABLE', 3, 'Fixture']]);
  }
  if (/^SHOW BINARY LOGS$/i.test(sql)) {
    return reply(conn, ['Log_name', 'File_size', 'Encrypted'], [[file, 606, 'No']]);
  }
  const page = /^SHOW BINLOG EVENTS IN 'mysql-bin\.000001' FROM (\d+) LIMIT (\d+)$/i.exec(sql);
  if (page) {
    const position = Number(page[1]);
    if (position !== 606 && !events.some(([pos]) => pos === position)) {
      return conn.writeError({ code: 1220, message: 'Invalid event position' });
    }
    const rows = events.filter(([pos]) => pos >= position).slice(0, Number(page[2]))
      .map(([pos, kind, end, info]) => [file, pos, kind, 17, end, info]);
    return reply(conn, ['Log_name', 'Pos', 'Event_type', 'Server_id', 'End_log_pos', 'Info'], rows);
  }
  if (/^(START TRANSACTION READ ONLY|ROLLBACK)$/i.test(sql)) return conn.writeOk();
  if (/^SELECT 1$/i.test(sql)) return reply(conn, ['1'], [[1]]);
  if (/^USE /i.test(sql)) return conn.writeOk();
  conn.writeError({ code: 1064, message: 'Query not supported by the binlog fixture' });
}

async function startBinlogServer({ pageDelayMs = 0, beforeBinlog } = {}) {
  const server = mysql.createServer();
  const sockets = new Set();
  let nextId = 0;
  server.on('connection', conn => {
    sockets.add(conn.stream);
    conn.stream.once('close', () => sockets.delete(conn.stream));
    conn.on('error', () => conn.stream.destroy());
    // mysql2's server mode leaves the sequence counter at the end of the reply.
    // Each new command on a pooled connection starts at sequence zero.
    let awaitingReply = false;
    conn.on('packet', () => { if (!awaitingReply) conn._resetSequenceId(); });
    conn.on('query', sql => {
      if (!pageDelayMs || !/^SHOW BINLOG EVENTS/i.test(sql)) return handle(conn, sql, beforeBinlog);
      awaitingReply = true;
      const timer = setTimeout(() => {
        if (conn.stream.destroyed) return;
        handle(conn, sql, beforeBinlog);
        conn._resetSequenceId();
        awaitingReply = false;
      }, pageDelayMs);
      timer.unref();
    });
    conn.on('stmt_prepare', () => conn.writeError({ code: 1064, message: 'Unsupported statement' }));
    conn.serverHandshake({
      protocolVersion: 10, serverVersion: '8.0.36-connbase-fixture',
      connectionId: ++nextId, statusFlags: 2, capabilityFlags: 0x00088201,
      characterSet: mysql.Charsets.UTF8MB4_GENERAL_CI,
      authCallback(_credentials, done) {
        done(null);
        conn._resetSequenceId();
      },
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server._server, 'listening');
  return {
    port: server._server.address().port,
    get connectionCount() { return nextId; },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

module.exports = { startBinlogServer };

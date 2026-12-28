import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { ConnectionConfig } from '../src/shared/types/connection';
import { ClickhouseAdapter } from '../plugins/connectors/clickhouse/adapter';
import { ElasticsearchAdapter } from '../plugins/connectors/elasticsearch/adapter';
import { buildExplainStatement, formatSqlPro, minifySql } from '../src/shared/utils/sqlFormatter';
import { buildDDLStatements, buildMutationSql, qualifyTable, quoteIdent } from '../src/shared/utils/sqlUtils';

const openServers: http.Server[] = [];

afterEach(async () => {
  while (openServers.length > 0) {
    const s = openServers.pop()!;
    await new Promise<void>((r) => s.close(() => r()));
  }
});

function startMockServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void
): Promise<number> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on('end', () => handler(req, Buffer.concat(chunks).toString('utf8'), res));
    });
    openServers.push(server);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : 0);
    });
  });
}

describe('Extended SQL dialects & sqlFormatter', () => {
  it('quotes identifiers and builds mutations for Dameng, ClickHouse, and MSSQL', () => {
    expect(quoteIdent('orders', 'mssql')).toBe('[orders]');
    expect(qualifyTable('orders', 'mssql', 'SalesDB', 'dbo')).toBe('[SalesDB].[dbo].[orders]');
    expect(qualifyTable('USERS', 'dameng', 'APP_SCHEMA')).toBe('"APP_SCHEMA"."USERS"');
    expect(qualifyTable('events', 'clickhouse', 'analytics')).toBe('`analytics`.`events`');

    const mssqlUpd = buildMutationSql(
      { type: 'update', primaryKeys: { id: 9 }, originalValues: { active: false }, changes: { active: true } },
      'users',
      'mssql',
      'Shop',
      'dbo'
    );
    expect(mssqlUpd).toBe('UPDATE [Shop].[dbo].[users] SET [active] = 1 WHERE [id] = 9 AND [active] = 0');

    const dmCreate = buildDDLStatements({
      dialect: 'dameng',
      database: 'APP',
      table: 'ORDERS',
      isNewTable: true,
      columns: [
        { name: 'ID', type: 'BIGINT', nullable: false, defaultValue: null, primaryKey: true, autoIncrement: true, status: 'added' },
      ],
    });
    expect(dmCreate[0]).toContain('IDENTITY(1,1) NOT NULL PRIMARY KEY');
  });

  it('formats, minifies, and builds EXPLAIN statements via sql-formatter', () => {
    const formatted = formatSqlPro('select a,b from users where id=1 order by a desc', 'mysql');
    expect(formatted).toContain('SELECT');
    expect(formatted).toContain('\nFROM');
    expect(formatted).toContain('\nWHERE');

    expect(minifySql('SELECT  a,\n  -- comment\n  b FROM  t')).toBe('SELECT a, b FROM t');
    expect(buildExplainStatement('SELECT * FROM orders;', 'sqlite')).toBe(
      'EXPLAIN QUERY PLAN SELECT * FROM orders'
    );
    expect(buildExplainStatement('SELECT * FROM orders;', 'postgresql')).toContain('EXPLAIN');
  });
});

describe('ElasticsearchAdapter & ClickhouseAdapter HTTP protocol', () => {
  it('connects, lists indices, searches DSL, and indexes docs against mock Elasticsearch', async () => {
    const port = await startMockServer((req, _body, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/') {
        res.end(JSON.stringify({ version: { number: '8.14.0' }, cluster_name: 'nexus-es' }));
      } else if (req.url?.startsWith('/_cat/indices')) {
        res.end(
          JSON.stringify([
            { index: 'orders-2026', health: 'green', status: 'open', 'docs.count': '120', 'store.size': '40960', pri: '1', rep: '0' },
          ])
        );
      } else if (req.url?.includes('/_search')) {
        res.end(
          JSON.stringify({
            took: 4,
            hits: {
              total: { value: 1 },
              hits: [{ _id: 'doc-1', _index: 'orders-2026', _score: 1.0, _source: { orderNo: 'ORD-1', total: 99 } }],
            },
          })
        );
      } else if (req.url?.includes('/_doc')) {
        res.end(JSON.stringify({ _id: 'doc-new', result: 'created' }));
      } else {
        res.end(JSON.stringify({}));
      }
    });

    const cfg: ConnectionConfig = {
      id: 'es-1',
      name: 'Mock ES',
      type: 'elasticsearch',
      env: 'local',
      host: '127.0.0.1',
      port,
      apiKey: 'demo-key',
      ssh: { enabled: false, host: '', port: 22, username: '', authMethod: 'password' },
      ssl: { enabled: false, rejectUnauthorized: true },
      createdAt: '',
      updatedAt: '',
    };

    const es = new ElasticsearchAdapter(cfg, '127.0.0.1', port);
    await es.connect();
    const ping = await es.ping();
    expect(ping.version).toBe('Elasticsearch 8.14.0');

    const indices = await es.getIndices();
    expect(indices).toHaveLength(1);
    expect(indices[0].name).toBe('orders-2026');
    expect(indices[0].docsCount).toBe(120);

    const search = await es.search({ connectionId: 'es-1', index: 'orders-2026', page: 1, pageSize: 10 });
    expect(search.total).toBe(1);
    expect(search.hits[0]._source.orderNo).toBe('ORD-1');

    const ins = await es.indexDocument('orders-2026', '{"orderNo":"ORD-2"}');
    expect(ins.success).toBe(true);
    expect(ins.id).toBe('doc-new');
    await es.disconnect();
  });

  it('pings, inspects databases/tables, and queries mock ClickHouse HTTP server', async () => {
    const port = await startMockServer((_req, body, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (body.includes('SELECT version()')) {
        res.end(JSON.stringify({ meta: [{ name: 'version', type: 'String' }], data: [{ version: '24.8.1' }] }));
      } else if (body.includes('system.databases')) {
        res.end(JSON.stringify({ data: [{ name: 'analytics' }, { name: 'system' }] }));
      } else if (body.includes('system.tables')) {
        res.end(JSON.stringify({ data: [{ name: 'page_views', engine: 'MergeTree', total_rows: 4200 }] }));
      } else {
        res.end(JSON.stringify({ meta: [{ name: 'cnt', type: 'UInt64' }], data: [{ cnt: 4200 }] }));
      }
    });

    const cfg: ConnectionConfig = {
      id: 'ch-1',
      name: 'Mock CH',
      type: 'clickhouse',
      env: 'local',
      host: '127.0.0.1',
      port,
      username: 'default',
      ssh: { enabled: false, host: '', port: 22, username: '', authMethod: 'password' },
      ssl: { enabled: false, rejectUnauthorized: true },
      createdAt: '',
      updatedAt: '',
    };

    const ch = new ClickhouseAdapter(cfg, '127.0.0.1', port);
    await ch.connect();
    expect((await ch.ping()).version).toBe('ClickHouse 24.8.1');

    const tree = await ch.getSchemaTree();
    expect(tree.databases.map((d) => d.name)).toEqual(['analytics']);
    expect(tree.databases[0].tables?.[0].name).toBe('page_views');

    const q = await ch.executeQuery('SELECT count() AS cnt FROM page_views', 'analytics');
    expect(q.hasError).toBe(false);
    expect(q.results[0].rows[0].cnt).toBe(4200);
    await ch.disconnect();
  });
});

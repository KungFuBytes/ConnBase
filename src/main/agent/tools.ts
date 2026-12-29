import type {
  AgentChartSpec,
  AgentFileDiff,
  ToolRiskLevel,
} from '../../shared/types/agent';
import type { ConnectionConfig } from '../../shared/types/connection';
import { buildExplainStatement } from '../../shared/utils/sqlFormatter';
import { isSqlDb, type SqlDialect } from '../../shared/utils/sqlUtils';
import type { ConnectionRegistry } from '../drivers/registry';
import type { AppStore } from '../storage/appStore';
import {
  assertReadOnlyShellCommand,
  assertReadOnlySql,
  enforceReadOnlyLimit,
  sanitizeRowsForLlm,
} from './guardrails';
import type { LlmToolDefinition } from './llmClient';

export interface ToolRuntimeContext {
  allowedIds?: ReadonlySet<string>;
  signal?: AbortSignal;
  store: AppStore;
  registry: ConnectionRegistry;
  schemaOnlyPrivacy: boolean;
  emitChart: (chart: AgentChartSpec) => void;
}

export interface AgentToolSpec {
  pluginId?: string;
  pluginAction?: string;
  pluginTargets?:Array<{id:string;revision:string;name:string;role:string}>;
  name: string;
  label: string;
  risk: ToolRiskLevel;
  definition: LlmToolDefinition;
  /** Extensions can be revoked in the middle of a running conversation. */
  authorized?: () => boolean;
  buildApprovalPreview?: (
    args: Record<string, unknown>,
    ctx: ToolRuntimeContext
  ) => Promise<{
    connection?: ConnectionConfig;
    previewText: string;
    fileDiff?: AgentFileDiff;
  }>;
  execute: (
    args: Record<string, unknown>,
    ctx: ToolRuntimeContext
  ) => Promise<{ summary: string; data: unknown; executedSql?: string }>;
}

function getConnOrThrow(store: AppStore, connectionId: string): ConnectionConfig {
  const conn = store.getConnectionById(connectionId);
  if (!conn) throw new Error(`未找到连接 ID: ${connectionId}`);
  return conn;
}

export function createAgentTools(): AgentToolSpec[] {
  return [
    // 1. list_connections
    {
      name: 'list_connections',
      label: '查看数据源连接列表',
      risk: 'read',
      definition: {
        type: 'function',
        function: {
          name: 'list_connections',
          description: 'Inspect only authorized connections and their live status. Identify connections by ID, never by name.',
          parameters: { type: 'object', properties: {} },
        },
      },
      execute: async (_args, ctx) => {
        const statuses = ctx.registry.getStatuses();
        const items = ctx.store.getConnections().filter(c => ctx.allowedIds?.has(c.id)).map((c) => ({
          id: c.id,
          name: c.name,
          type: c.type,
          env: c.env,
          database: c.database,
          readOnly: Boolean(c.readOnly),
          connected: statuses[c.id]?.status === 'connected',
          serverVersion: statuses[c.id]?.serverVersion,
        }));
        return {
          summary: `共 ${items.length} 个配置，${items.filter((i) => i.connected).length} 个已连接`,
          data: items,
        };
      },
    },

    // 2. sql_get_schema
    {
      name: 'sql_get_schema',
      label: '获取 SQL 库表目录',
      risk: 'read',
      definition: {
        type: 'function',
        function: {
          name: 'sql_get_schema',
          description: 'Get databases, schemas, tables, and views of a connected SQL database.',
          parameters: {
            type: 'object',
            properties: {
              connectionId: { type: 'string', description: 'Active SQL connection ID' },
            },
            required: ['connectionId'],
          },
        },
      },
      execute: async (args, ctx) => {
        const connId = String(args.connectionId || '');
        const tree = await ctx.registry.getSqlAdapter(connId).getSchemaTree();
        const totalTables = tree.databases.reduce(
          (acc, d) =>
            acc +
            (d.tables?.length ?? 0) +
            (d.schemas?.reduce((sAcc, s) => sAcc + s.tables.length, 0) ?? 0),
          0
        );
        return {
          summary: `获取 ${tree.databases.length} 个库，共 ${totalTables} 张表`,
          data: tree,
        };
      },
    },

    // 3. sql_get_table_structure
    {
      name: 'sql_get_table_structure',
      label: '读取表结构/索引/外键',
      risk: 'read',
      definition: {
        type: 'function',
        function: {
          name: 'sql_get_table_structure',
          description: 'Inspect columns, primary keys, indexes, foreign keys, and CREATE TABLE DDL for a specific table.',
          parameters: {
            type: 'object',
            properties: {
              connectionId: { type: 'string' },
              database: { type: 'string' },
              table: { type: 'string' },
              schema: { type: 'string' },
            },
            required: ['connectionId', 'database', 'table'],
          },
        },
      },
      execute: async (args, ctx) => {
        const struct = await ctx.registry
          .getSqlAdapter(String(args.connectionId))
          .getTableStructure(
            String(args.database),
            String(args.table),
            args.schema ? String(args.schema) : undefined
          );
        return {
          summary: `${struct.table}: ${struct.columns.length} 列, ${struct.indexes.length} 索引, ${struct.foreignKeys.length} 外键`,
          data: struct,
        };
      },
    },

    // 4. sql_readonly_query
    {
      name: 'sql_readonly_query',
      label: '执行只读 SQL 查询',
      risk: 'read',
      definition: {
        type: 'function',
        function: {
          name: 'sql_readonly_query',
          description: 'Execute a read-only SELECT / WITH / SHOW / DESCRIBE SQL query (automatically limited to 50 rows). Never use for INSERT/UPDATE/DELETE/DDL.',
          parameters: {
            type: 'object',
            properties: {
              connectionId: { type: 'string' },
              database: { type: 'string' },
              sql: { type: 'string', description: 'Single read-only SQL SELECT statement' },
            },
            required: ['connectionId', 'sql'],
          },
        },
      },
      execute: async (args, ctx) => {
        const connId = String(args.connectionId);
        const conn = getConnOrThrow(ctx.store, connId);
        const rawSql = String(args.sql || '');
        const dialect: SqlDialect = isSqlDb(conn.type) ? conn.type : 'sqlite';
        assertReadOnlySql(rawSql,dialect);
        const limitedSql = enforceReadOnlyLimit(rawSql, dialect, 50);

        const res = await ctx.registry
          .getSqlAdapter(connId)
          .executeQuery(limitedSql, args.database ? String(args.database) : undefined, ctx.signal);

        if (res.hasError) {
          throw new Error(res.results.find((r) => r.error)?.error || 'SQL 执行失败');
        }
        const first = res.results[0];
        const sanitized = sanitizeRowsForLlm(first?.rows || [], {
          maxRows: 30,
          schemaOnly: ctx.schemaOnlyPrivacy,
        });
        return {
          executedSql: limitedSql,
          summary: `返回 ${first?.rowCount ?? 0} 行 (${res.totalDurationMs} ms)`,
          data: {
            executedSql: limitedSql,
            durationMs: res.totalDurationMs,
            columns: first?.columns.map((c) => c.name) || [],
            ...sanitized,
          },
        };
      },
    },

    // 5. sql_explain
    {
      name: 'sql_explain',
      label: '执行 SQL EXPLAIN 计划',
      risk: 'read',
      definition: {
        type: 'function',
        function: {
          name: 'sql_explain',
          description: 'Run EXPLAIN / EXPLAIN QUERY PLAN on a SQL query to diagnose slow queries and index usage.',
          parameters: {
            type: 'object',
            properties: {
              connectionId: { type: 'string' },
              database: { type: 'string' },
              sql: { type: 'string' },
            },
            required: ['connectionId', 'sql'],
          },
        },
      },
      execute: async (args, ctx) => {
        const connId = String(args.connectionId);
        const conn = getConnOrThrow(ctx.store, connId);
        const dialect: SqlDialect = isSqlDb(conn.type) ? conn.type : 'sqlite';
        const input=String(args.sql || '');
        assertReadOnlySql(input,dialect);
        const explainSql = buildExplainStatement(input, dialect);
        const res = await ctx.registry
          .getSqlAdapter(connId)
          .executeQuery(explainSql, args.database ? String(args.database) : undefined, ctx.signal);
        if (res.hasError) {
          throw new Error(res.results.find((r) => r.error)?.error || 'EXPLAIN 失败');
        }
        return {
          summary: `已获取执行计划 (${res.totalDurationMs} ms)`,
          executedSql: explainSql,
          data: { explainSql, ...sanitizeRowsForLlm(res.results[0]?.rows || [], { schemaOnly: ctx.schemaOnlyPrivacy }) },
        };
      },
    },

    // 6. mongo_find
    {
      name: 'mongo_find',
      label: '查询 MongoDB 文档',
      risk: 'read',
      definition: {
        type: 'function',
        function: {
          name: 'mongo_find',
          description: 'Query documents in a MongoDB collection with optional JSON filter and sort.',
          parameters: {
            type: 'object',
            properties: {
              connectionId: { type: 'string' },
              database: { type: 'string' },
              collection: { type: 'string' },
              filterJson: { type: 'string', description: 'JSON filter object, e.g. {"status":"active"}' },
              sortJson: { type: 'string' },
              limit: { type: 'number' },
            },
            required: ['connectionId', 'database', 'collection'],
          },
        },
      },
      execute: async (args, ctx) => {
        const res = await ctx.registry.getMongoAdapter(String(args.connectionId)).findDocuments({
          connectionId: String(args.connectionId),
          database: String(args.database),
          collection: String(args.collection),
          filterJson: args.filterJson ? String(args.filterJson) : '{}',
          sortJson: args.sortJson ? String(args.sortJson) : '{}',
          page: 1,
          pageSize: Math.min(30, Number(args.limit) || 15),
        });
        const sanitized = sanitizeRowsForLlm(res.documents, {
          maxRows: 20,
          schemaOnly: ctx.schemaOnlyPrivacy,
        });
        return {
          summary: `命中 ${res.totalCount} 条文档 (${res.durationMs} ms)`,
          data: { totalCount: res.totalCount, indexes: ctx.schemaOnlyPrivacy ? undefined : res.indexes, ...sanitized },
        };
      },
    },

    // 7. redis_scan_and_get
    {
      name: 'redis_scan_and_get',
      label: '扫描并查看 Redis Key',
      risk: 'read',
      definition: {
        type: 'function',
        function: {
          name: 'redis_scan_and_get',
          description: 'Scan keys matching a pattern in a Redis DB and optionally inspect a specific key value and TTL.',
          parameters: {
            type: 'object',
            properties: {
              connectionId: { type: 'string' },
              db: { type: 'number', description: 'Redis logical DB index (0-15)' },
              pattern: { type: 'string', description: 'Glob pattern, e.g. user:*' },
              inspectKey: { type: 'string', description: 'Optional exact key name to inspect full value' },
            },
            required: ['connectionId'],
          },
        },
      },
      execute: async (args, ctx) => {
        const adapter = ctx.registry.getRedisAdapter(String(args.connectionId));
        const db = Number(args.db ?? 0);
        if (args.inspectKey) {
          if (ctx.schemaOnlyPrivacy) throw new Error('结构保护模式只允许读取键数量。');
          const detail = await adapter.getKeyDetail(db, String(args.inspectKey));
          return {
            summary: `Key ${detail.key} (${detail.type}, TTL ${detail.ttl}s)`,
            data: detail,
          };
        }
        const scan = await adapter.scanKeys({
          connectionId: String(args.connectionId),
          db,
          pattern: args.pattern ? String(args.pattern) : '*',
          count: 50,
        });
        return {
          summary: `扫描返回 ${scan.keys.length} 个 Key (DB 总计 ${scan.totalDbSize})`,
          data: ctx.schemaOnlyPrivacy
            ? { totalDbSize: scan.totalDbSize, scanned: scan.keys.length }
            : { totalDbSize: scan.totalDbSize, keys: scan.keys.slice(0, 40) },
        };
      },
    },

    // 8. es_search
    {
      name: 'es_search',
      label: '查询 Elasticsearch 索引',
      risk: 'read',
      definition: {
        type: 'function',
        function: {
          name: 'es_search',
          description: 'Execute a read-only Elasticsearch DSL search on an index or list indices if index is omitted.',
          parameters: {
            type: 'object',
            properties: {
              connectionId: { type: 'string' },
              index: { type: 'string' },
              queryJson: { type: 'string' },
            },
            required: ['connectionId'],
          },
        },
      },
      execute: async (args, ctx) => {
        const adapter = ctx.registry.getEsAdapter(String(args.connectionId));
        if (!args.index) {
          const indices = await adapter.getIndices();
          return { summary: `共 ${indices.length} 个索引`, data: indices.slice(0, 50) };
        }
        const res = await adapter.search({
          connectionId: String(args.connectionId),
          index: String(args.index),
          queryJson: args.queryJson ? String(args.queryJson) : '{"query":{"match_all":{}}}',
          page: 1,
          pageSize: 15,
        });
        const rows = res.hits.map((h) => ({ _id: h._id, ...h._source }));
        const sanitized = sanitizeRowsForLlm(rows, {
          maxRows: 15,
          schemaOnly: ctx.schemaOnlyPrivacy,
        });
        return {
          summary: `命中 ${res.total} 条文档 (took ${res.tookMs} ms)`,
          data: { total: res.total, tookMs: res.tookMs, ...sanitized },
        };
      },
    },

    // 9. ssh_exec_readonly
    {
      name: 'ssh_exec_readonly',
      label: '执行 SSH 只读诊断命令',
      risk: 'read',
      definition: {
        type: 'function',
        function: {
          name: 'ssh_exec_readonly',
          description: 'Run safe read-only Linux diagnostic commands (ls, df, free, ps, tail, grep, docker ps/logs, systemctl status, ss, etc.) on a connected SSH server.',
          parameters: {
            type: 'object',
            properties: {
              connectionId: { type: 'string' },
              command: { type: 'string' },
            },
            required: ['connectionId', 'command'],
          },
        },
      },
      execute: async (args, ctx) => {
        const cmd = String(args.command || '');
        assertReadOnlyShellCommand(cmd);
        const res = await ctx.registry.getSshAdapter(String(args.connectionId)).execCommand(cmd);
        const out = res.stdout.length > 6000 ? `${res.stdout.slice(0, 6000)}\n...(truncated)` : res.stdout;
        return {
          summary: `退出码 ${res.code} · 输出 ${res.stdout.length} 字符`,
          data: { code: res.code, stdout: out, stderr: res.stderr.slice(0, 1500) },
        };
      },
    },

    // 10. sftp_list_dir
    {
      name: 'sftp_list_dir',
      label: '浏览 SFTP 远程目录',
      risk: 'read',
      definition: {
        type: 'function',
        function: {
          name: 'sftp_list_dir',
          description: 'List files and directories at a remote path via SFTP.',
          parameters: {
            type: 'object',
            properties: {
              connectionId: { type: 'string' },
              remotePath: { type: 'string' },
            },
            required: ['connectionId'],
          },
        },
      },
      execute: async (args, ctx) => {
        const res = await ctx.registry
          .getSshAdapter(String(args.connectionId))
          .listDir(args.remotePath ? String(args.remotePath) : '~');
        return {
          summary: `${res.path}: ${res.entries.length} 项`,
          data: {
            path: res.path,
            entries: res.entries.slice(0, 80).map((e) => ({
              name: e.name,
              isDirectory: e.isDirectory,
              size: e.size,
              permissions: e.permissions,
              modifiedAt: e.modifiedAt,
            })),
          },
        };
      },
    },

    // 11. sftp_read_file
    {
      name: 'sftp_read_file',
      label: '读取 SFTP 远程文件',
      risk: 'read',
      definition: {
        type: 'function',
        function: {
          name: 'sftp_read_file',
          description: 'Read a remote text/config/log file via SFTP (optionally returning only the last N lines).',
          parameters: {
            type: 'object',
            properties: {
              connectionId: { type: 'string' },
              remotePath: { type: 'string' },
              tailLines: { type: 'number', description: 'Optional: only return the last N lines' },
            },
            required: ['connectionId', 'remotePath'],
          },
        },
      },
      execute: async (args, ctx) => {
        const res = await ctx.registry
          .getSshAdapter(String(args.connectionId))
          .readFile(String(args.remotePath));
        let content = res.content;
        const tail = Number(args.tailLines);
        if (Number.isFinite(tail) && tail > 0) {
          const lines = content.split(/\r?\n/);
          content = lines.slice(-tail).join('\n');
        }
        if (content.length > 8000) {
          content = `${content.slice(0, 8000)}\n...(truncated, total ${res.size} bytes)`;
        }
        return {
          summary: `读取 ${args.remotePath} (${res.size} B)`,
          data: { path: args.remotePath, size: res.size, content },
        };
      },
    },

    // 12. render_chart (UI visualization tool)
    {
      name: 'render_chart',
      label: '渲染数据统计图表',
      risk: 'read',
      definition: {
        type: 'function',
        function: {
          name: 'render_chart',
          description: 'Render an interactive bar, line, or pie chart directly inside the chat response to visualize query metrics.',
          parameters: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              type: { type: 'string', enum: ['bar', 'line', 'pie'] },
              xKey: { type: 'string', description: 'Category / label field name in each data row' },
              yKey: { type: 'string', description: 'Numeric value field name in each data row' },
              data: {
                type: 'array',
                items: { type: 'object' },
                description: 'Array of data points (max 25 items)',
              },
            },
            required: ['title', 'type', 'xKey', 'yKey', 'data'],
          },
        },
      },
      execute: async (args, ctx) => {
        const chart: AgentChartSpec = {
          title: String(args.title || '数据统计'),
          type: (['bar', 'line', 'pie'].includes(String(args.type))
            ? String(args.type)
            : 'bar') as 'bar' | 'line' | 'pie',
          xKey: String(args.xKey || 'label'),
          yKey: String(args.yKey || 'value'),
          data: Array.isArray(args.data)
            ? (args.data.slice(0, 25) as Array<Record<string, unknown>>)
            : [],
        };
        ctx.emitChart(chart);
        return {
          summary: `已渲染${chart.type === 'bar' ? '柱状图' : chart.type === 'line' ? '折线图' : '饼图'}「${chart.title}」(${chart.data.length} 项)`,
          data: { rendered: true },
        };
      },
    },

    // ─── WRITE / APPROVAL-GATED TOOLS ──────────────────────────

    // 13. sql_execute_write
    {
      name: 'sql_execute_write',
      label: '执行写入/DDL SQL（需审批）',
      risk: 'write',
      definition: {
        type: 'function',
        function: {
          name: 'sql_execute_write',
          description: 'Propose and execute write SQL (INSERT, UPDATE, DELETE, CREATE TABLE, ALTER TABLE, CREATE INDEX). Requires user approval before running.',
          parameters: {
            type: 'object',
            properties: {
              connectionId: { type: 'string' },
              database: { type: 'string' },
              sql: { type: 'string' },
              reason: { type: 'string', description: 'Clear explanation of why this write operation is needed' },
            },
            required: ['connectionId', 'sql', 'reason'],
          },
        },
      },
      buildApprovalPreview: async (args, ctx) => {
        const conn = getConnOrThrow(ctx.store, String(args.connectionId));
        return {
          connection: conn,
          previewText: String(args.sql || ''),
        };
      },
      execute: async (args, ctx) => {
        const connection=getConnOrThrow(ctx.store,String(args.connectionId));
        if(connection.readOnly)throw new Error('当前连接为只读模式，禁止 AI 写入。');
        const res = await ctx.registry
          .getSqlAdapter(String(args.connectionId))
          .executeQuery(String(args.sql), args.database ? String(args.database) : undefined);
        if (res.hasError) {
          throw new Error(res.results.find((r) => r.error)?.error || 'SQL 执行失败');
        }
        const affected = res.results.reduce((a, r) => a + (r.affectedRows ?? r.rowCount), 0);
        return {
          summary: `执行成功，影响 ${affected} 行 (${res.totalDurationMs} ms)`,
          data: res.results.map((r) => ({ sql: r.sql, message: r.message, affectedRows: r.affectedRows })),
        };
      },
    },

    // 14. ssh_exec_write
    {
      name: 'ssh_exec_write',
      label: '执行 SSH 运维命令（需审批）',
      risk: 'write',
      definition: {
        type: 'function',
        function: {
          name: 'ssh_exec_write',
          description: 'Propose and execute a mutating/administrative Linux shell command over SSH (e.g. restarting services, cleaning files). Requires user approval.',
          parameters: {
            type: 'object',
            properties: {
              connectionId: { type: 'string' },
              command: { type: 'string' },
              reason: { type: 'string' },
            },
            required: ['connectionId', 'command', 'reason'],
          },
        },
      },
      buildApprovalPreview: async (args, ctx) => {
        const conn = getConnOrThrow(ctx.store, String(args.connectionId));
        return {
          connection: conn,
          previewText: String(args.command || ''),
        };
      },
      execute: async (args, ctx) => {
        const res = await ctx.registry
          .getSshAdapter(String(args.connectionId))
          .execCommand(String(args.command));
        return {
          summary: `退出码 ${res.code}`,
          data: {
            code: res.code,
            stdout: res.stdout.slice(0, 4000),
            stderr: res.stderr.slice(0, 1500),
          },
        };
      },
    },

    // 15. sftp_write_file (With automatic before/after Diff preview!)
    {
      name: 'sftp_write_file',
      label: '修改 SFTP 远程文件（Diff 审批）',
      risk: 'write',
      definition: {
        type: 'function',
        function: {
          name: 'sftp_write_file',
          description: 'Propose updating or creating a remote file over SFTP. Automatically shows a before/after diff for user approval.',
          parameters: {
            type: 'object',
            properties: {
              connectionId: { type: 'string' },
              remotePath: { type: 'string' },
              newContent: { type: 'string' },
              reason: { type: 'string' },
            },
            required: ['connectionId', 'remotePath', 'newContent', 'reason'],
          },
        },
      },
      buildApprovalPreview: async (args, ctx) => {
        const connId = String(args.connectionId);
        const remotePath = String(args.remotePath);
        const conn = getConnOrThrow(ctx.store, connId);
        let oldContent = '';
        try {
          const existing = await ctx.registry.getSshAdapter(connId).readFile(remotePath);
          oldContent = existing.content;
        } catch {
          oldContent = '';
        }
        return {
          connection: conn,
          previewText: `写入远程文件: ${remotePath}`,
          fileDiff: {
            remotePath,
            oldContent,
            newContent: String(args.newContent ?? ''),
          },
        };
      },
      execute: async (args, ctx) => {
        const res = await ctx.registry
          .getSshAdapter(String(args.connectionId))
          .writeFile(String(args.remotePath), String(args.newContent ?? ''));
        if (!res.success) {
          throw new Error(res.error || 'SFTP 写入失败');
        }
        return {
          summary: `已更新远程文件 ${args.remotePath}`,
          data: { success: true, remotePath: args.remotePath },
        };
      },
    },
  ];
}

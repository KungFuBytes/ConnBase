import fs from 'node:fs';
import {version} from '../../package.json';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { stripVTControlCharacters } from 'node:util';
import {isBridgeFile} from '../shared/utils/bridgeFile';
import type { PluginCapabilityInfo } from '../shared/types/pluginCapability';
import { scriptLimits, type ScriptResult } from '../shared/types/pluginScript';

interface BridgeConnectionInfo {
  url: string;
  token: string;
  source: string;
  pid?: number;
}

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = Object.create(null);
  const booleanFlags = new Set([
    'help',
    'h',
    'json',
    'stdin',
    'write',
    'version',
    'v',
  ]);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx > 2) {
        flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      } else {
        const key = arg.slice(2);
        if (booleanFlags.has(key)) {
          flags[key] = true;
        } else {
          const next = argv[i + 1];
          if (next !== undefined && !next.startsWith('-')) {
            flags[key] = next;
            i++;
          } else {
            flags[key] = true;
          }
        }
      }
    } else if (arg.startsWith('-') && arg.length === 2) {
      const key = arg.slice(1);
      if (booleanFlags.has(key)) {
        flags[key] = true;
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('-')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function defaultBridgeFilePath(): string {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'connbase', 'bridge.json');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'connbase', 'bridge.json');
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdg, 'connbase', 'bridge.json');
}

function resolveBridgeInfo(flags: Record<string, string | boolean>,mcp=false): BridgeConnectionInfo {
  const flagUrl = typeof flags.url === 'string' ? flags.url.trim() : '';
  const flagToken = typeof flags.token === 'string' ? flags.token.trim() : '';
  const envUrl = (process.env.NEXUS_BRIDGE_URL || '').trim();
  const envToken = (process.env.NEXUS_BRIDGE_TOKEN || '').trim();
  if(mcp && !(envToken || flagToken))throw Error('请在桌面为此 MCP 客户端签发令牌，设置 NEXUS_BRIDGE_TOKEN');
  const selected=flagUrl || envUrl;
  if(selected && !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/?$/.test(selected))
    throw Error('本机桥接地址须为 http://127.0.0.1 加端口');

  if ((flagUrl || envUrl) && (flagToken || envToken)) {
    return {
      url: (flagUrl || envUrl).replace(/\/+$/, ''),
      token: flagToken || envToken,
      source: flagUrl ? 'cli-flags' : 'env',
    };
  }

  const bridgeFile =
    (typeof flags['bridge-file'] === 'string' && flags['bridge-file']) ||
    process.env.NEXUS_BRIDGE_FILE ||
    defaultBridgeFilePath();

  if (!fs.existsSync(bridgeFile)) {
    throw new Error(
      `未发现运行中的 ConnBase 本机桥接服务 (${bridgeFile})。\n` +
        `请先启动 ConnBase 桌面端，并确认「AI 模型中心 -> MCP & CLI 接入」已开启；\n` +
        `或通过环境变量 NEXUS_BRIDGE_URL / NEXUS_BRIDGE_TOKEN 指定地址与令牌。`
    );
  }

  let parsed:unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(bridgeFile, 'utf8'));
  } catch {
    throw new Error(`无法解析本机桥接配置文件: ${bridgeFile}`);
  }

  if (!isBridgeFile(parsed)) {
    throw new Error('本机桥接配置文件格式无效，请用当前版本桌面重新启动桥接');
  }

  return {
    url: (flagUrl || envUrl || `http://127.0.0.1:${parsed.port}`).replace(/\/+$/, ''),
    token: flagToken || envToken || parsed.cliToken,
    source: bridgeFile,
    pid: parsed.pid,
  };
}

async function apiRequest<T = Record<string, unknown>>(
  bridge: BridgeConnectionInfo,
  method: 'GET' | 'POST',
  endpoint: string,
  body?: unknown
): Promise<T> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${bridge.token}`,
  };
  let payload: string | undefined;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }

  let resp: Response;
  try {
    resp = await fetch(`${bridge.url}${endpoint}`, {
      method,
      headers,
      body: payload,
      ...(endpoint.startsWith('/api/v1/plugins') && { redirect: 'error' }),
    });
  } catch (err) {
    throw new Error(
      `无法连接本机桥接服务 (${bridge.url}): ${err instanceof Error ? err.message : String(err)}。\n` +
        `请确认 ConnBase 桌面端正在运行。`
    );
  }

  const text = await resp.text();
  let json: Record<string, unknown> = {};
  if (text) {
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}: ${text}`);
      }
      return text as unknown as T;
    }
  }

  if (!resp.ok) {
    const errMsg = typeof json.error === 'string' ? json.error : `HTTP ${resp.status}`;
    throw new Error(errMsg);
  }

  return json as T;
}

// ─── Formatting Helpers ──────────────────────────────────────

function formatCell(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'object') {
    const s = JSON.stringify(value);
    return s.length > 80 ? `${s.slice(0, 77)}...` : s;
  }
  const str = String(value).replace(/\r?\n/g, ' ');
  return str.length > 80 ? `${str.slice(0, 77)}...` : str;
}

function displayWidth(str: string): number {
  let w = 0;
  for (const ch of str) {
    const cp = ch.codePointAt(0) || 0;
    // Basic CJK / full-width width check
    if (
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6)
    ) {
      w += 2;
    } else {
      w += 1;
    }
  }
  return w;
}

function padRight(str: string, targetWidth: number): string {
  const diff = Math.max(0, targetWidth - displayWidth(str));
  return str + ' '.repeat(diff);
}

function renderTable(columns: string[], rows: Array<Record<string, unknown> | unknown[]>): string {
  if (columns.length === 0) return '(no columns)';
  const matrix = rows.map((r) => columns.map((c, i) => formatCell(Array.isArray(r) ? r[i] : r[c])));
  const widths = columns.map((c, idx) =>
    Math.max(displayWidth(c), ...matrix.map((row) => displayWidth(row[idx])))
  );

  const sep = '+' + widths.map((w) => '-'.repeat(w + 2)).join('+') + '+';
  const header = '| ' + columns.map((c, idx) => padRight(c, widths[idx])).join(' | ') + ' |';
  const body = matrix.map(
    (row) => '| ' + row.map((cell, idx) => padRight(cell, widths[idx])).join(' | ') + ' |'
  );
  return [sep, header, sep, ...body, sep].join('\n');
}

function toCsv(columns: string[], rows: Array<Record<string, unknown>>): string {
  const escape = (val: unknown): string => {
    if (val === null || val === undefined) return '';
    const str = typeof val === 'object' ? JSON.stringify(val) : String(val);
    if (/[",\r\n]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };
  return [
    columns.map(escape).join(','),
    ...rows.map((r) => columns.map((c) => escape(r[c])).join(',')),
  ].join('\n');
}

function printHelp(): void {
  console.log(`ConnBase CLI (connbase) v${version}
默认连接本机桌面端。使用 --profile 明确选择独立只读模式。

无需桌面端的命令（授权配置与桌面完全分开，输出 JSON）：
  connbase --profile <file> doctor          检查签名包、连接与授权列
  connbase --profile <file> ls              列出允许的连接和表别名
  connbase --profile <file> schema <conn> <table>
  connbase --profile <file> summary <conn> <table>  统计总行数与逐列空值
  connbase --profile <file> rows <conn> <table> [--page 1] [--limit 50]
  connbase --profile <file> mcp             启动独立只读 MCP stdio
  connbase --profile <file> web [--port 7357] 启动本机只读 Web 工作台

用法:
  connbase <command> [options]

命令:
  status                                  检查本机 MCP/CLI 桥接服务连通性
  ls [--json]                             列出当前授权暴露的连接配置
  plugin list [--json]                    列出已授权 CLI 的插件，JSON 输出含输入定义的数组
  plugin run <id> (--text <文本> | --stdin) [--json]
  plugin run <id> --action <动作> [--target <连接动作目标>] (--args <JSON> | --stdin) [--json]
                                          通过底座运行插件，JSON 输出含 type 的结果对象
  plugin run <id> --connection <名称或ID> --file <日志名> --position <起点> --limit <数量>
                                          分析一页 Binlog，另可指定 --text 或 --stdin 及 --json
  test <conn>                             测试指定连接（支持名称或 ID）
  schema <conn> [table] [--db <db>] [--schema <s?>] [--json]
                                          查看库表/集合/索引结构或单表字段详情
  query <conn> "<sql>" [--db <db>] [--format table|json|csv] [--write]
                                          执行 SQL 查询（默认强制只读，加 --write 放行写入）
  redis <conn> "<cmd>" [--db <n>] [--json]
                                          执行 Redis 命令（如 "INFO memory" / "KEYS user:*"）
  mongo <conn> <db> <collection> [--filter '{}'] [--sort '{}'] [--limit 20]
                                          查询 MongoDB 文档
  es <conn> [index] [--query '{}'] [--limit 20]
                                          列出 Elasticsearch 索引或检索文档
  ssh <conn> "<cmd>" [--write] [--json]   执行 SSH 远程命令（默认只读白名单护栏）
  sftp ls <conn> [remotePath] [--json]    列出 SFTP 远程目录
  sftp cat <conn> <remotePath>            读取 SFTP 远程文本文件
  export <conn> <table> [--db <db>] [--schema <s?>] [--format csv|json|sql] [-o <file>]
                                          导出表/集合/索引数据到标准输出或文件
  mcp                                     启动 MCP stdio，须提供单独的客户端令牌

全局选项:
  --url <http://127.0.0.1:port>           指定桥接服务地址（或设置 NEXUS_BRIDGE_URL）
  --token <bearer-token>                  指定认证令牌（或设置 NEXUS_BRIDGE_TOKEN）
  --bridge-file <path>                    指定 bridge.json 路径（或设置 NEXUS_BRIDGE_FILE）
  -h, --help                              显示帮助信息
`);
}

// Plugin commands only submit data to the local host. No packages or programs are loaded here.
function pluginBridge(flags: ParsedArgs['flags']): BridgeConnectionInfo {
  const bridge = resolveBridgeInfo(flags);
  const url = new URL(bridge.url);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('插件只能通过本机 ConnBase 桥接服务调用。');
  }
  return { ...bridge, url: url.origin };
}

async function readPluginText(): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > scriptLimits.maxTextBytes) throw new Error('插件输入不能超过 64 KiB。');
    chunks.push(chunk);
  }
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
}

function binlogArgs(flags: ParsedArgs['flags']) {
  const { connection, file, position, limit } = flags;
  if (connection === undefined && file === undefined && position === undefined && limit === undefined) return;
  if (typeof connection !== 'string' || !connection.trim() || typeof file !== 'string' || !file.trim() ||
      typeof position !== 'string' || typeof limit !== 'string') {
    throw new Error('Binlog 分析需要 --connection、--file、--position 和 --limit。');
  }
  if (!/^\d+$/.test(position) || Number(position) < 4 || Number(position) > 0xffffffff) {
    throw new Error('--position 必须为 4 到 4294967295 之间的整数。');
  }
  if (!/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > 500) {
    throw new Error('--limit 必须为 1 到 500 之间的整数。');
  }
  return { connectionId: connection, file, position: Number(position), limit: Number(limit) };
}

async function pluginCommand({ positionals, flags }: ParsedArgs) {
  const [, action, id] = positionals;
  const allowed = new Set(['json', 'url', 'token', 'bridge-file']);
  if (action === 'run') {
    for (const key of ['action', 'target', 'args', 'text', 'stdin', 'connection', 'file', 'position', 'limit']) allowed.add(key);
  }
  for (const [key, value] of Object.entries(flags)) {
    const bool = key === 'stdin' || key === 'json';
    if (!allowed.has(key) || (bool ? value !== true : typeof value !== 'string')) {
      throw new Error('无效的插件参数 --' + key);
    }
  }
  if (action === 'list' && positionals.length === 2) {
    const { plugins } = await apiRequest<{ plugins: PluginCapabilityInfo[] }>(
      pluginBridge(flags), 'GET', '/api/v1/plugins'
    );
    if (!Array.isArray(plugins)) throw new Error('底座返回的插件清单无效。');
    if (flags.json) console.log(JSON.stringify(plugins, null, 2));
    else if (!plugins.length) console.log('暂无已授权 CLI 的插件。请在扩展中心检查插件权限。');
    else console.log(stripVTControlCharacters(renderTable(
      ['ID', 'ACTION', 'TARGET', 'NAME', 'VERSION', 'MIN APP', 'KIND', 'DESCRIPTION'],
      plugins.map(p => [p.id, p.action || '-', p.target || '-', p.name, p.version, p.minAppVersion, p.kind, p.description])
    )));
    return;
  }
  if (action !== 'run' || positionals.length !== 3 || !id) {
    throw new Error('用法: connbase plugin list 或 connbase plugin run <id> [选项]');
  }
  const page = binlogArgs(flags);
  const structured=flags.action!==undefined || flags.args!==undefined;
  if(flags.target!==undefined && (!structured || typeof flags.target!=='string' ||
    !/^[0-9a-f-]{36}$/.test(flags.target)))throw Error('请用 plugin list --json 核对当前连接动作目标。');
  if(structured && (typeof flags.action!=='string' || !/^[a-z][a-z0-9_]{0,23}$/.test(flags.action) ||
    page || flags.text!==undefined || !!flags.stdin===(flags.args!==undefined))){
    throw Error('请使用 --action 指定动作，并使用 --args 或 --stdin 提供一个 JSON 对象。');
  }
  if (flags.stdin && flags.text !== undefined) throw new Error('--stdin 与 --text 不能同时使用。');
  if (!structured && !page && !flags.stdin && flags.text === undefined) throw new Error('请指定 --text 或 --stdin。');
  const bridge = pluginBridge(flags);
  const text = flags.stdin ? await readPluginText() : String(flags.args ?? flags.text ?? '');
  if (Buffer.byteLength(text) > scriptLimits.maxTextBytes) throw new Error('插件输入不能超过 64 KiB。');
  let args:unknown;
  if(structured){
    try{args=JSON.parse(text);}catch{throw Error('动作参数必须是合法的 JSON 对象。');}
    if(!args || typeof args!=='object' || Array.isArray(args))throw Error('动作参数必须是 JSON 对象。');
  }
  const { result } = await apiRequest<{ result: ScriptResult }>(
    bridge, 'POST', '/api/v1/plugins/run', structured
      ? {id,action:flags.action,target:flags.target,arguments:args} : {id,arguments:{text,...page}}
  );
  if (!result || !['text', 'json', 'table'].includes(result.type)) throw new Error('底座返回的插件结果无效。');
  if (flags.json) console.log(JSON.stringify(result, null, 2));
  else if (result.type === 'json') console.log(JSON.stringify(result.value, null, 2));
  else if (result.type === 'table') console.log(stripVTControlCharacters(renderTable(result.columns, result.rows)));
  else console.log(stripVTControlCharacters(result.text));
}

// ─── Stdio MCP Bridge (`connbase mcp`) ────────────────────────

async function runMcpStdioBridge(flags: Record<string, string | boolean>): Promise<void> {
  const rl = readline.createInterface({ input:process.stdin, crlfDelay:Infinity });
  const calls = new Map<string|number, AbortController>();
  let session: {id:string;bridge:BridgeConnectionInfo} | undefined;
  let chain = Promise.resolve();
  const error = (id:unknown, code:number, message:string) => {
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', id, error:{code,message}})+'\n');
  };
  const headers = (bridge:BridgeConnectionInfo) => ({
    'Content-Type':'application/json',
    Authorization:'Bearer '+bridge.token,
    ...(session && {'Mcp-Session-Id':session.id}),
  });

  // Read notifications immediately. Preserve the input order for ordinary messages.
  rl.on('line', raw => {
    if (!raw.trim()) return;
    let msg:Record<string,unknown>;
    try {
      msg = JSON.parse(raw);
    } catch {
      chain = chain.then(()=>error(null,-32700,'Parse error: invalid JSON'));
      return;
    }
    if (!msg || Array.isArray(msg) || typeof msg!=='object' || msg.jsonrpc!=='2.0' || typeof msg.method!=='string') {
      chain = chain.then(()=>error(null,-32600,'Invalid Request'));
      return;
    }
    const hasId = Object.hasOwn(msg,'id');
    if (msg.method==='notifications/cancelled' && !hasId) {
      const id = (msg.params as {requestId?:unknown} | undefined)?.requestId;
      if (typeof id==='number' || typeof id==='string') calls.get(id)?.abort();
      return;
    }

    const id = msg.id;
    const tracked = msg.method==='tools/call' && (typeof id==='string' || typeof id==='number');
    if (tracked && calls.has(id)) {
      chain = chain.then(()=>error(id,-32600,'Duplicate active request id'));
      return;
    }
    const controller = new AbortController();
    if (tracked) calls.set(id,controller);
    const {signal} = controller;
    chain = chain.then(async () => {
      try {
        if (signal.aborted) return;
        const bridge = resolveBridgeInfo(flags,true);
        if (session && (session.bridge.url!==bridge.url || session.bridge.token!==bridge.token)) {
          throw Error('桥接已变化，请重新连接 MCP。');
        }
        const resp = await fetch(bridge.url+'/mcp', {
          method:'POST', headers:headers(bridge), body:JSON.stringify(msg), signal, redirect:'error',
        });
        const body = (await resp.text()).trim();
        if (signal.aborted || resp.status===202 || resp.status===204) return;
        if (!resp.ok) {
          if (hasId) error(id,-32001,'Bridge HTTP '+resp.status);
          return;
        }
        if (msg.method==='initialize') {
          const key = resp.headers.get('Mcp-Session-Id');
          if (key) session = {id:key,bridge};
        }
        if (body) process.stdout.write(body+'\n');
      } catch (err) {
        if (hasId && !signal.aborted) error(id,-32000,err instanceof Error ? err.message : String(err));
      } finally {
        if (tracked) calls.delete(id);
      }
    });
  });

  await new Promise<void>(resolve=>rl.once('close',()=>{void chain.then(resolve);}));
  if (session) {
    const {bridge} = session;
    try {
      const response = await fetch(bridge.url+'/mcp', {
        method:'DELETE', headers:headers(bridge), signal:AbortSignal.timeout(1500), redirect:'error',
      });
      await response.body?.cancel();
    } catch { /* Disconnected sessions also expire on the host. */ }
  }
}

// ─── Main Command Dispatcher ─────────────────────────────────

async function main(): Promise<void> {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const cmd = (positionals[0] || '').toLowerCase();

  if (flags.version || flags.v) {
    console.log('connbase '+version);
    return;
  }

  if (!cmd || cmd === 'help' || flags.help || flags.h) {
    printHelp();
    return;
  }

  if ('profile' in flags) {
    const {standalone}=await import('./standalone');
    return standalone(positionals,flags);
  }

  if (cmd === 'mcp') {
    await runMcpStdioBridge(flags);
    return;
  }

  if (cmd === 'plugin') return pluginCommand({ positionals, flags });

  const bridge = resolveBridgeInfo(flags);

  if (cmd === 'status') {
    const health = await apiRequest<{
      ok: boolean;
      app: string;
      version: string;
      mcpEndpoint: string;
    }>(bridge, 'GET', '/api/v1/health');
    const connData = await apiRequest<{ connections: unknown[] }>(
      bridge,
      'GET',
      '/api/v1/connections'
    );
    const out = {
      ok: health.ok,
      app: health.app,
      version: health.version,
      url: bridge.url,
      mcpEndpoint: `${bridge.url}${health.mcpEndpoint}`,
      allowedConnections: connData.connections.length,
      source: bridge.source,
    };
    if (flags.json) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(`ConnBase Local Bridge: RUNNING`);
      console.log(`  URL          : ${out.url}`);
      console.log(`  MCP Endpoint : ${out.mcpEndpoint}`);
      console.log(`  Connections  : ${out.allowedConnections} allowed`);
      console.log(`  Config Source: ${out.source}`);
    }
    return;
  }

  if (cmd === 'ls' || cmd === 'list') {
    const data = await apiRequest<{
      connections: Array<{
        id: string;
        name: string;
        type: string;
        env: string;
        target: string;
        database: string;
        readOnly: boolean;
        connected: boolean;
      }>;
    }>(bridge, 'GET', '/api/v1/connections');

    if (flags.json) {
      console.log(JSON.stringify(data.connections, null, 2));
      return;
    }

    if (data.connections.length === 0) {
      console.log('当前没有对 MCP/CLI 授权暴露的连接（请检查桌面端「MCP & CLI 接入」白名单与 PROD 保护设置）。');
      return;
    }

    const rows = data.connections.map((c) => ({
      NAME: c.name,
      TYPE: c.type,
      ENV: c.env.toUpperCase(),
      TARGET: c.target,
      STATUS: c.connected ? 'connected' : 'idle',
      MODE: c.readOnly ? 'RO' : 'RW',
    }));
    console.log(renderTable(['NAME', 'TYPE', 'ENV', 'TARGET', 'STATUS', 'MODE'], rows));
    return;
  }

  if (cmd === 'test') {
    const conn = positionals[1];
    if (!conn) throw new Error('用法: connbase test <connectionNameOrId>');
    const res = await apiRequest<{
      success: boolean;
      latencyMs: number;
      serverVersion?: string;
      message?: string;
    }>(bridge, 'POST', '/api/v1/test', { connection: conn });

    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.success) {
      console.log(`OK (${res.latencyMs} ms)${res.serverVersion ? ` - ${res.serverVersion}` : ''}`);
    } else {
      console.error(`FAIL: ${res.message || 'unknown error'}`);
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === 'schema') {
    const conn = positionals[1];
    const table = positionals[2];
    if (!conn) throw new Error('用法: connbase schema <conn> [table] [--db <db>] [--schema <schema>]');
    const res = await apiRequest<Record<string, unknown>>(bridge, 'POST', '/api/v1/schema', {
      connection: conn,
      table,
      database: typeof flags.db === 'string' ? flags.db : undefined,
      schema: typeof flags.schema === 'string' ? flags.schema : undefined,
    });

    if (flags.json || res.kind !== 'table') {
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    const struct = res.structure as {
      database: string;
      table: string;
      columns: Array<{
        name: string;
        type: string;
        nullable: boolean;
        primaryKey: boolean;
        defaultValue?: string;
        comment?: string;
      }>;
    };
    console.log(`Table: ${struct.database}.${struct.table}`);
    console.log(
      renderTable(
        ['COLUMN', 'TYPE', 'NULLABLE', 'PK', 'DEFAULT', 'COMMENT'],
        struct.columns.map((col) => ({
          COLUMN: col.name,
          TYPE: col.type,
          NULLABLE: col.nullable ? 'YES' : 'NO',
          PK: col.primaryKey ? 'PK' : '',
          DEFAULT: col.defaultValue ?? '',
          COMMENT: col.comment ?? '',
        }))
      )
    );
    return;
  }

  if (cmd === 'query' || cmd === 'sql') {
    const conn = positionals[1];
    const sqlText = positionals.slice(2).join(' ').trim();
    if (!conn || !sqlText) {
      throw new Error('用法: connbase query <conn> "<sql>" [--db <db>] [--format table|json|csv] [--write]');
    }
    const res = await apiRequest<{
      hasError: boolean;
      totalDurationMs: number;
      results: Array<{
        columns: Array<{ name: string }>;
        rows: Array<Record<string, unknown>>;
        affectedRows?: number;
        error?: string;
        durationMs: number;
      }>;
    }>(bridge, 'POST', '/api/v1/query', {
      connection: conn,
      sql: sqlText,
      database: typeof flags.db === 'string' ? flags.db : undefined,
      allowWrite: Boolean(flags.write),
    });

    const format = (typeof flags.format === 'string' ? flags.format : flags.json ? 'json' : 'table').toLowerCase();
    if (format === 'json') {
      console.log(JSON.stringify(res, null, 2));
      if (res.hasError) process.exitCode = 1;
      return;
    }

    for (const set of res.results || []) {
      if (set.error) {
        console.error(`SQL Error: ${set.error}`);
        process.exitCode = 1;
        continue;
      }
      const cols = set.columns.map((c) => c.name);
      if (cols.length > 0) {
        if (format === 'csv') {
          console.log(toCsv(cols, set.rows));
        } else {
          console.log(renderTable(cols, set.rows));
          console.log(`(${set.rows.length} rows, ${set.durationMs} ms)`);
        }
      } else {
        console.log(`OK (affectedRows: ${set.affectedRows ?? 0}, ${set.durationMs} ms)`);
      }
    }
    return;
  }

  if (cmd === 'redis') {
    const conn = positionals[1];
    const command = positionals.slice(2).join(' ').trim();
    if (!conn || !command) throw new Error('用法: connbase redis <conn> "<command>" [--db <n>]');
    const res = await apiRequest<{ output: string; isError?: boolean; durationMs: number }>(
      bridge,
      'POST',
      '/api/v1/redis',
      {
        connection: conn,
        command,
        db: typeof flags.db === 'string' ? Number(flags.db) : undefined,
      }
    );
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(res.output);
    }
    if (res.isError) process.exitCode = 1;
    return;
  }

  if (cmd === 'mongo') {
    const conn = positionals[1];
    const database = positionals[2];
    const collection = positionals[3];
    if (!conn || !database || !collection) {
      throw new Error('用法: connbase mongo <conn> <db> <collection> [--filter "{}"] [--sort "{}"] [--limit 20]');
    }
    const res = await apiRequest<Record<string, unknown>>(bridge, 'POST', '/api/v1/mongo', {
      connection: conn,
      database,
      collection,
      filterJson: typeof flags.filter === 'string' ? flags.filter : '{}',
      sortJson: typeof flags.sort === 'string' ? flags.sort : '{}',
      limit: typeof flags.limit === 'string' ? Number(flags.limit) : 20,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'es') {
    const conn = positionals[1];
    const index = positionals[2];
    if (!conn) throw new Error('用法: connbase es <conn> [index] [--query "{}"] [--limit 20]');
    const res = await apiRequest<Record<string, unknown>>(bridge, 'POST', '/api/v1/es', {
      connection: conn,
      index,
      queryJson: typeof flags.query === 'string' ? flags.query : undefined,
      limit: typeof flags.limit === 'string' ? Number(flags.limit) : 20,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'ssh') {
    const conn = positionals[1];
    const command = positionals.slice(2).join(' ').trim();
    if (!conn || !command) throw new Error('用法: connbase ssh <conn> "<command>" [--write]');
    const res = await apiRequest<{ stdout: string; stderr: string; code: number }>(
      bridge,
      'POST',
      '/api/v1/ssh',
      {
        connection: conn,
        command,
        allowWrite: Boolean(flags.write),
      }
    );
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      if (res.stdout) process.stdout.write(res.stdout);
      if (res.stderr) process.stderr.write(res.stderr);
    }
    if (res.code !== 0) process.exitCode = res.code;
    return;
  }

  if (cmd === 'sftp') {
    const sub = (positionals[1] || '').toLowerCase();
    const conn = positionals[2];
    const remotePath = positionals[3];
    if (sub === 'ls') {
      if (!conn) throw new Error('用法: connbase sftp ls <conn> [remotePath]');
      const res = await apiRequest<{
        path: string;
        entries: Array<{
          name: string;
          isDirectory: boolean;
          isSymlink: boolean;
          size: number;
          permissions: string;
        }>;
      }>(bridge, 'POST', '/api/v1/sftp/ls', { connection: conn, remotePath });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`Directory: ${res.path}`);
        console.log(
          renderTable(
            ['PERMS', 'TYPE', 'SIZE', 'NAME'],
            res.entries.map((e) => ({
              PERMS: e.permissions,
              TYPE: e.isDirectory ? 'dir' : e.isSymlink ? 'link' : 'file',
              SIZE: e.size,
              NAME: e.name,
            }))
          )
        );
      }
      return;
    }
    if (sub === 'cat' || sub === 'read') {
      if (!conn || !remotePath) throw new Error('用法: connbase sftp cat <conn> <remotePath>');
      const res = await apiRequest<{ content: string; truncated?: boolean }>(
        bridge,
        'POST',
        '/api/v1/sftp/read',
        { connection: conn, remotePath }
      );
      process.stdout.write(res.content);
      if (!res.content.endsWith('\n')) process.stdout.write('\n');
      return;
    }
    throw new Error('用法: connbase sftp <ls|cat> <conn> [remotePath]');
  }

  if (cmd === 'export') {
    const conn = positionals[1];
    const table = positionals[2];
    if (!conn || !table) {
      throw new Error('用法: connbase export <conn> <table> [--db <db>] [--format csv|json|sql] [-o <file>]');
    }
    const format = (typeof flags.format === 'string' ? flags.format : 'csv').toLowerCase();
    const res = await apiRequest<{ rowCount: number; format: string; content: string }>(
      bridge,
      'POST',
      '/api/v1/export',
      {
        connection: conn,
        table,
        database: typeof flags.db === 'string' ? flags.db : undefined,
        schema: typeof flags.schema === 'string' ? flags.schema : undefined,
        format,
      }
    );
    const outPath =
      (typeof flags.o === 'string' && flags.o) ||
      (typeof flags.out === 'string' && flags.out) ||
      '';
    if (outPath) {
      fs.writeFileSync(outPath, res.content, 'utf8');
      console.log(`Exported ${res.rowCount} rows (${res.format}) -> ${path.resolve(outPath)}`);
    } else {
      process.stdout.write(res.content);
      if (res.content && !res.content.endsWith('\n')) process.stdout.write('\n');
    }
    return;
  }

  throw new Error(`未知命令 "${cmd}"，请运行 connbase --help 查看帮助。`);
}

main().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});

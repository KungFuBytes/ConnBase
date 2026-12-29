import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSync } from 'esbuild';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

const dir = mkdtempSync(join(tmpdir(), 'cb-cli-plugins-'));
const cli = join(dir, 'cli.cjs');
const bridge = join(dir, 'bridge.json');
const plugin = {
  id: 'example.upper', name: '文本转换', version: '1.0.0', minAppVersion:'2.0.0-beta.4', kind: 'text',
  description: '转换文本', inputSchema: { type: 'object' },
};
const requests: unknown[] = [];
const server = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
  requests.push({ method: req.method, path: req.url, body });
  res.setHeader('Content-Type', 'application/json');
  if (req.headers.authorization !== 'Bearer '+'e'.repeat(64)) {
    res.statusCode = 401;
    return res.end(JSON.stringify({ error: 'invalid token' }));
  }
  if (req.method === 'GET' && req.url === '/api/v1/plugins') {
    return res.end(JSON.stringify({ plugins: [plugin] }));
  }
  if (req.method === 'POST' && req.url === '/api/v1/plugins/run') {
    if (body.id === plugin.id) {
      return res.end(JSON.stringify({ result: { type: 'text', text: body.arguments.text.toUpperCase() } }));
    }
    if (body.id === 'tools.binlog') {
      return res.end(JSON.stringify({ result: { type: 'table', columns: ['对象', '行数'], rows: [['orders', 10]] } }));
    }
    if (body.id === 'example.redirect') {
      res.writeHead(307, { Location: '/api/v1/plugins' });
      return res.end();
    }
  }
  res.statusCode = 403;
  res.end(JSON.stringify({ error: '插件未授权' }));
});

beforeAll(async () => {
  buildSync({ entryPoints: ['src/cli/index.ts'], outfile: cli, bundle: true, platform: 'node', format: 'cjs' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  writeFileSync(bridge, JSON.stringify({ port: (server.address() as AddressInfo).port, pid:process.pid,updatedAt:new Date().toISOString(),cliToken:'e'.repeat(64) }));
});
beforeEach(() => { requests.length = 0; });
afterAll(async () => {
  server.close();
  await once(server, 'close');
  rmSync(dir, { force: true, recursive: true });
});

function run(args: string[], stdin = '') {
  return new Promise<{ stdout: string; stderr: string; status: number | null }>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'plugin', ...args], {
      windowsHide: true,
      env: { ...process.env, NEXUS_BRIDGE_URL: '', NEXUS_BRIDGE_TOKEN: '', NEXUS_BRIDGE_FILE: bridge },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', status => resolve({ status, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

it('lists only the capabilities advertised by the local bridge, with their input schemas', async () => {
  const output = await run(['list', '--json']);
  expect(output.status, output.stderr).toBe(0);
  expect(JSON.parse(output.stdout)).toEqual([plugin]);
  expect(requests).toEqual([{ method: 'GET', path: '/api/v1/plugins' }]);
  const table = (await run(['list'])).stdout;
  expect(table).toContain('文本转换');
  expect(table).toContain(plugin.minAppVersion);
});

it('sends UTF-8 stdin unchanged and prints a typed JSON result', async () => {
  const text = '中文 🐬\r\nhello\n';
  const output = await run(['run', plugin.id, '--stdin', '--json'], text);
  expect(output.status, output.stderr).toBe(0);
  expect(JSON.parse(output.stdout)).toEqual({ type: 'text', text: text.toUpperCase() });
  expect(requests).toEqual([{
    method: 'POST', path: '/api/v1/plugins/run', body: { id: plugin.id, arguments: { text } },
  }]);
  expect((await run(['run', plugin.id, '--text=--abc'])).stdout.trim()).toBe('--ABC');
});

it('forwards Binlog page coordinates as typed arguments and formats tabular output', async () => {
  const output = await run(['run', 'tools.binlog', '--connection', '开发', '--file', 'mysql-bin.000012',
    '--position', '4', '--limit', '50']);
  expect(output.status, output.stderr).toBe(0);
  expect(output.stdout).toContain('orders');
  expect(output.stdout).toContain('行数');
  expect(requests).toEqual([{
    method: 'POST', path: '/api/v1/plugins/run',
    body: { id: 'tools.binlog', arguments: {
      text: '', connectionId: '开发', file: 'mysql-bin.000012', position: 4, limit: 50,
    } },
  }]);
});

it('propagates bridge refusal without a local fallback or data on stdout', async () => {
  const denied = await run(['run', 'example.denied', '--text', 'private', '--json']);
  expect(denied).toMatchObject({ status: 1, stdout: '', stderr: expect.stringContaining('插件未授权') });
  const invalid = await run(['list', '--token', 'wrong']);
  expect(invalid).toMatchObject({ status: 1, stdout: '', stderr: expect.stringContaining('invalid token') });
  expect(requests.length).toBe(2);
});

it('never follows redirects or runs a package when the bridge is unavailable', async () => {
  const redirect = await run(['run', 'example.redirect', '--text', 'private']);
  expect(redirect).toMatchObject({ status: 1, stdout: '' });
  const missing = await run(['list', '--bridge-file', join(dir, 'absent.json')]);
  expect(missing).toMatchObject({ status: 1, stdout: '', stderr: expect.stringContaining('未发现运行中的') });
  expect(requests.length).toBe(1);
});

it('rejects invalid inputs and nonlocal bridges before sending any request', async () => {
  const page = ['--connection', 'demo', '--file', 'mysql-bin.000012'];
  for (const args of [
    ['list', '--stdin'], ['list', '--url', 'https://example.invalid'],
    ['run', plugin.id], ['run', plugin.id, '--text'], ['run', plugin.id, '--text', 'x', '--stdin'],
    ['run', plugin.id, '--text', 'x', '--script', 'none'],
    ['run', plugin.id, ...page], ['run', plugin.id, ...page, '--position', '4.1', '--limit', '1'],
    ['run', plugin.id, ...page, '--position', '4', '--limit', '501'],
  ]) {
    const output = await run(args);
    expect(output, args.join(' ')).toMatchObject({ status: 1, stdout: '' });
  }
  const oversized = await run(['run', plugin.id, '--stdin'], '汉'.repeat(22_000));
  expect(oversized).toMatchObject({ status: 1, stderr: expect.stringContaining('64 KiB') });
  expect(requests).toEqual([]);
}, 20_000);

import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DiagnosticService } from '../src/main/diagnostics/service';

let dir: string;
let service: DiagnosticService;
const endpoint = 'https://updates.example.invalid/app';
const event = {source: 'plugin', code: 'execution_failed', pluginId: 'tools.json', pluginVersion: '2.1.3'} as const;
const send = vi.fn(async (_url: string, _opts: RequestInit) => Response.json({code: 10000, data: null}));
const create = (origin = endpoint) => new DiagnosticService(dir, origin, () => true, () => {});
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cb-diagnostics-'));
  vi.stubGlobal('fetch', send);
  service = create();
});
afterEach(() => {
  service.pause();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  send.mockClear();
  rmSync(dir, { recursive: true, force: true });
});

it('starts off and keeps the profile and network untouched without consent', async () => {
  service.capture(event);
  await service.flush();
  expect(service.snapshot().enabled).toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect(readdirSync(dir)).toEqual([]);
});

it('only sends known codes and explicit fields after consent and never records raw errors', async () => {
  const secrets = 'SELECT private_payload FROM private_table';
  service.configure(true);
  service.capture({ ...event, code: secrets } as any);
  service.capture({ ...event, pluginId: '../../unsafe' });
  service.capture({ ...event, pluginVersion: 'bogus' });
  service.capture({ ...event, message: secrets, stack: secrets, token: secrets } as any);
  await service.flush();
  expect(send).toHaveBeenCalledTimes(1);
  const [url, req] = send.mock.calls[0];
  expect(url).toBe(endpoint + '/api/client/diagnostics');
  expect(req).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error' });
  expect(new Headers(req.headers).get('Idempotency-Key')).toMatch(/^[a-f0-9-]{36}$/);
  expect(JSON.parse(String(req.body))).toEqual({ ...event, version: expect.stringMatching(/^\d+\./),
    platform: process.platform, arch: process.arch });
  expect(JSON.stringify(service.snapshot())).not.toContain(secrets);
  expect(readFileSync(join(dir,'diagnostics.json'),'utf8')).not.toContain(secrets);
  expect(service.snapshot().pending).toBe(0);
});

it('keeps failed deliveries across restart, suppresses bursts and reuses the same event key', async () => {
  send.mockRejectedValueOnce(new Error('offline: private message'));
  service.configure(true);
  for(let i=0; i<15; i++) service.capture(event);
  await service.flush();
  expect(service.snapshot()).toMatchObject({ pending: 1, error: expect.stringMatching(/重试/) });
  expect(JSON.stringify(service.snapshot())).not.toContain('private');
  service.pause();
  service = create();
  await service.flush();
  const keys = send.mock.calls.map(([, req]) => new Headers(req.headers).get('Idempotency-Key'));
  expect(keys).toEqual([keys[0],keys[0]]);
  expect(service.snapshot()).toMatchObject({pending:0,enabled:true});
  service.configure(false);
  expect(create().snapshot()).toMatchObject({enabled:false,recent:[]});
});

it('stays local without a configured endpoint, expires entries and requires fresh consent after destination changes', async () => {
  vi.useFakeTimers();
  service = create('');
  service.configure(true);
  service.capture(event);
  await service.flush();
  expect(service.snapshot().recent).toHaveLength(1);
  expect(service.snapshot().pending).toBe(0);
  expect(create().snapshot().enabled).toBe(false);
  vi.setSystemTime(Date.now()+8*86400000);
  expect(create('').snapshot().recent).toHaveLength(0);
  expect(send).not.toHaveBeenCalled();
});

it('rejects unknown keys in the stored queue without overwriting or transmitting it', async () => {
  service.configure(true);
  service.capture(event);
  service.pause();
  const file=join(dir,'diagnostics.json');
  const json=JSON.parse(readFileSync(file,'utf8'));
  json.rows[0].body.stack='sensitive';
  const broken=JSON.stringify(json);
  writeFileSync(file,broken);
  service=create();
  expect(service.snapshot()).toMatchObject({enabled:false,blocked:true});
  expect(()=>service.configure(true)).toThrow(/原文件/);
  await service.flush();
  expect(send).not.toHaveBeenCalled();
  expect(readFileSync(file,'utf8')).toBe(broken);
});

it('stops an in-flight send on opt-out, clears the queue, and never replays it', async () => {
  service.configure(true);
  send.mockImplementationOnce((_url, req) => new Promise((_resolve,reject) =>
    req.signal!.addEventListener('abort', () => reject(new Error('canceled')))));
  service.capture(event);
  const pending = service.flush();
  service.configure(false);
  await pending;
  service = create();
  service.configure(true);
  await service.flush();
  expect(service.snapshot()).toMatchObject({pending:0,recent:[]});
  expect(send).toHaveBeenCalledTimes(1);
});

it('never processes HTTP destinations, even if an option is handed to the service directly', () => {
  expect(() => create('http://unsafe.example')).toThrow();
});

it('expires undelivered events before the cloud 24-hour deduplication window closes', async () => {
  vi.useFakeTimers();
  service.configure(true);
  service.capture(event);
  vi.setSystemTime(Date.now()+24*3600000);
  await service.flush();
  expect(send).not.toHaveBeenCalled();
  expect(service.snapshot().pending).toBe(0);
});

it('limits bursts, pauses on lock, then resumes the existing queue only on unlock', async () => {
  vi.useFakeTimers();
  let unlocked = true;
  service = new DiagnosticService(dir, endpoint, () => unlocked, () => {});
  service.configure(true);
  for (let i=0; i<30; i++) service.capture({...event,pluginId:'tools.demo'+i});
  expect(service.snapshot().pending).toBe(20);
  unlocked = false;
  service.pause();
  await vi.advanceTimersByTimeAsync(61000);
  service.capture({source:'renderer',code:'render_error'});
  await service.flush();
  expect(send).not.toHaveBeenCalled();
  unlocked = true;
  service.schedule();
  await vi.advanceTimersByTimeAsync(1500);
  expect(send).toHaveBeenCalledTimes(20);
  expect(service.snapshot().pending).toBe(0);
});

it('stops uploads for the session even if local storage fails while turning collection off', async () => {
  const {renameSync,mkdirSync} = await import('node:fs');
  service.configure(true);
  service.capture(event);
  const file = join(dir,'diagnostics.json');
  renameSync(file,join(dir,'kept.json'));
  mkdirSync(file);
  expect(service.configure(false)).toMatchObject({ enabled:false, blocked:true, error:expect.stringMatching(/本次/) });
  service.capture(event);
  await service.flush();
  expect(send).not.toHaveBeenCalled();
});

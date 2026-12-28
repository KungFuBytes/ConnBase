import fs from 'node:fs';
import http from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentStore } from '../src/main/agent/agentStore';
import { testModelProfile } from '../src/main/agent/llmClient';
import { testCrypto } from './fixtures/testCrypto';

let dir: string;
let store: AgentStore;
const savedKey = 'private-key-for-this-endpoint';
const reload = () => new AgentStore(dir, testCrypto(dir));
const readFile = () => fs.readFileSync(path.join(dir, 'nexusdb-agent.json'), 'utf8');

beforeEach(() => {
  vi.stubEnv('DEEPSEEK_API_KEY', savedKey);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'connbase-agent-key-'));
  store = reload();
  expect(store.getConfig().profiles.every(profile => !profile.apiKey)).toBe(true);
  store.saveProfile({ ...store.getConfig().profiles[0], apiKey: savedKey });
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('AI profile credentials', () => {
  it('refuses cached profiles and writes while locked, then reads from disk after unlock', async () => {
    const vault = testCrypto(dir);
    vault.sealWorkspace('{}');
    const password = 'test-password-for-locking';
    await vault.configure('', password, 15, true, () => {});
    const current = new AgentStore(dir, vault);
    const draft = current.publicConfig().profiles[0];
    const before = readFile();
    vault.lock();
    expect(() => current.getConfig()).toThrow(/锁定/);
    current.suspend();
    expect(() => current.publicConfig()).toThrow(/锁定/);
    expect(() => current.resolveProfile(draft)).toThrow(/锁定/);
    expect(() => current.saveProfile(draft)).toThrow(/锁定/);
    expect(() => current.getAuditLogs()).toThrow(/锁定/);
    expect(() => current.clearAuditLogs()).toThrow(/锁定/);
    expect(readFile()).toBe(before);
    await vault.unlock(password);
    expect(current.resolveProfile(draft).apiKey).toBe(savedKey);
  }, 15000);

  it('never replaces a missing or corrupt file on resume', () => {
    const file = path.join(dir, 'nexusdb-agent.json');
    store.suspend();
    fs.unlinkSync(file);
    expect(() => store.getConfig()).toThrow(/原文件已保留/);
    expect(fs.existsSync(file)).toBe(false);
    fs.writeFileSync(file, 'corrupt');
    expect(() => store.getConfig()).toThrow(/原文件已保留/);
    expect(readFile()).toBe('corrupt');
  });

  it('keeps keys out of the renderer, including after editing and reloading a profile', () => {
    const config = store.publicConfig();
    expect(JSON.stringify(config)).not.toContain(savedKey);
    for (const profile of config.profiles) expect(profile).not.toHaveProperty('apiKey');
    const profile = config.profiles[0];
    expect(profile.savedApiKey).toBe(true);
    const edited = { ...profile, model: 'new-model' };
    expect(store.resolveProfile(edited).apiKey).toBe(savedKey);
    store.saveProfile(edited);
    expect(readFile()).not.toContain(savedKey);
    expect(readFile()).not.toContain('savedApiKey');
    const reopened = reload();
    expect(reopened.publicConfig().profiles[0]).toEqual(edited);
    expect(reopened.getConfig().profiles[0].apiKey).toBe(savedKey);
  });

  it.each([
    { baseUrl: 'https://other.example/v1' },
    { baseUrl: 'https://api.deepseek.com/v2' },
    { baseUrl: 'http://api.deepseek.com/v1' },
    { kind: 'anthropic' as const },
    { id: 'new-profile' },
  ])('blocks test and save with a retained key at a new target %j', change => {
    const before = readFile();
    const draft = { ...store.publicConfig().profiles[0], ...change };
    expect(() => store.resolveProfile(draft)).toThrow(/API Key/);
    expect(() => store.saveProfile(draft)).toThrow(/API Key/);
    expect(readFile()).toBe(before);
  });

  it('supports explicit replacement and removal without changing the saved key during tests', () => {
    const draft = { ...store.publicConfig().profiles[0], baseUrl: 'https://other.example/v1',
      savedApiKey: false, apiKey: 'fresh-secret' };
    expect(store.resolveProfile(draft).apiKey).toBe('fresh-secret');
    expect(store.getConfig().profiles[0].apiKey).toBe(savedKey);
    store.saveProfile(draft);
    expect(reload().getConfig().profiles[0].apiKey).toBe('fresh-secret');
    expect(JSON.stringify(store.publicConfig())).not.toContain('fresh-secret');
    const cleared = { ...store.publicConfig().profiles[0], savedApiKey: false };
    expect(store.resolveProfile(cleared).apiKey).toBeFalsy();
    store.saveProfile(cleared);
    expect(reload().getConfig().profiles[0].apiKey).toBeFalsy();
    expect(store.publicConfig().profiles[0].savedApiKey).toBe(false);
    expect(() => store.resolveProfile({ ...cleared, savedApiKey: true })).toThrow(/API Key/);
  });

  it('rejects ambiguous requests and bulk profile writes without touching the original', () => {
    const before = readFile();
    const { profiles } = store.publicConfig();
    const profile = profiles[0];
    expect(() => store.saveConfig({ profiles })).toThrow();
    expect(() => store.saveProfile({ ...profile, savedApiKey: undefined })).toThrow();
    expect(() => store.saveProfile({ ...profile, apiKey: 'replacement' })).toThrow();
    const embedded = new URL('https://example.org');
    embedded.username = 'demo';
    embedded.password = 'fixture';
    expect(() => store.saveProfile({ ...profile, savedApiKey: false, baseUrl: embedded.href })).toThrow();
    expect(readFile()).toBe(before);
  });

  it.each(['openai-compatible', 'anthropic'] as const)('does not return echoed %s authorization in connectivity results', async kind => {
    let reply = 'http-error';
    let receivedKey = false;
    const server = http.createServer((req, res) => {
      const credential = req.headers.authorization ?? req.headers['x-api-key'];
      receivedKey = credential === (kind === 'anthropic' ? savedKey : 'Bearer ' + savedKey);
      if (reply === 'http-error') {
        res.writeHead(401).end(JSON.stringify({ error: { message: credential } }));
        return;
      }
      const event = reply === 'stream-error' ? { type: 'error', error: { message: credential } }
        : kind === 'anthropic' ? { type: 'content_block_delta', delta: { type: 'text_delta', text: credential } }
        : { choices: [{ delta: { content: credential } }] };
      res.setHeader('Content-Type', 'text/event-stream');
      res.end('data: ' + JSON.stringify(event) + '\n\n');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
      const profile = { ...store.getConfig().profiles[0], kind, baseUrl };
      const denied = await testModelProfile(profile, true);
      expect(receivedKey).toBe(true);
      expect(denied.success).toBe(false);
      expect(denied.message).toContain('401');
      expect(denied.message).not.toContain(savedKey);
      reply = 'stream-error';
      const interrupted = await testModelProfile(profile, true);
      expect(interrupted.success).toBe(false);
      expect(interrupted.message).not.toContain(savedKey);
      reply = 'success';
      const ok = await testModelProfile(profile, true);
      expect(ok.success).toBe(true);
      expect(ok.message).not.toContain(savedKey);
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });
});

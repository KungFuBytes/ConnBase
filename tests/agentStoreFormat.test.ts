import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentStore } from '../src/main/agent/agentStore';
import type { ModelProfile } from '../src/shared/types/agent';
import { testCrypto } from './fixtures/testCrypto';

let root: string;
let dir: string;
let file: string;

beforeEach(() => {
  vi.stubEnv('DEEPSEEK_API_KEY', '');
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'connbase-agent-format-'));
  dir = path.join(root, 'fresh');
  file = path.join(dir, 'nexusdb-agent.json');
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

function openStore() {
  return new AgentStore(dir, testCrypto(dir));
}

function sealed(data: unknown) {
  return JSON.stringify({ version: 3, payload: testCrypto(dir).encrypt(JSON.stringify(data)) });
}

function expectRejected(raw: string) {
  fs.writeFileSync(file, raw, 'utf8');
  expect(openStore).toThrow(/^无法读取 nexusdb-agent\.json，配置格式无效或凭据解密失败，原文件已保留。$/);
  expect(fs.readFileSync(file, 'utf8')).toBe(raw);
}

describe('AgentStore current file format', () => {
  it('initializes only a new directory and round trips optional fields, secrets and logs', () => {
    const store = openStore();
    const initial = store.getConfig();
    expect(openStore().getConfig()).toEqual(initial);
    const profile: ModelProfile = {
      id: 'local', name: 'Local', kind: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:8000/v1', model: 'example',
    };
    store.saveProfile(profile);
    store.saveProfile({
      ...profile, id: 'remote', kind: 'anthropic', apiKey: 'test-api-secret',
      temperature: 0, maxTokens: 1024, isBuiltin: false,
    });
    const config = store.saveConfig({
      activeProfileId: 'local', permissionMode: 'ask', offlineMode: true,
      mcpBridge: { ...initial.mcpBridge, port: 0, allowedConnectionIds: ['one'] },
    });
    const log = store.addAuditLog({
      toolName: 'test', summary: 'ok', risk: 'read', decision: 'auto', success: true, durationMs: 0,
    });
    const raw = fs.readFileSync(file, 'utf8');
    expect(raw).not.toContain('test-api-secret');
    expect(raw).not.toContain(initial.mcpBridge.cliToken);
    expect(raw).not.toContain(profile.baseUrl);
    expect(raw).not.toContain(log.id);
    expect(JSON.parse(raw)).toEqual({ version: 3, payload: expect.stringMatching(/^enc:safe:/) });
    const reloaded = openStore();
    expect(reloaded.getConfig()).toEqual(config);
    expect(reloaded.getAuditLogs()).toEqual([log]);
  });

  it.each([undefined, 0, 1, 2, 4, '3'])('rejects version %s without replacing the file', (version) => {
    openStore();
    const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    expectRejected(JSON.stringify({ ...disk, version }));
  });

  it.each(['ollama', 'local-gguf', 'unknown'])('rejects %s on disk and before saving', (kind) => {
    const store = openStore();
    const config = store.getConfig();
    const raw = fs.readFileSync(file, 'utf8');
    const profile = { ...config.profiles[1], kind } as ModelProfile;
    expect(() => store.saveProfile(profile)).toThrow();
    expect(() => store.saveConfig({ profiles: [config.profiles[0], profile] })).toThrow();
    expect(store.getConfig()).toEqual(config);
    expect(fs.readFileSync(file, 'utf8')).toBe(raw);
    config.profiles[1] = profile;
    expectRejected(sealed({ config, auditLogs: [] }));
  });

  it('rejects broken JSON and incomplete files instead of creating defaults', () => {
    const config = openStore().getConfig();
    expectRejected('{"apiKey":"never print this secret"');
    expectRejected(sealed({ config }));
    expectRejected(sealed({ config, auditLogs: [{}] }));
    for (const patch of [
      { profiles: [] }, { activeProfileId: 'missing' }, { permissionMode: 'invalid' },
      { offlineMode: undefined }, { mcpBridge: undefined },
      { profiles: [config.profiles[0], config.profiles[0]] },
      { profiles: [{ ...config.profiles[0], savedApiKey: true }] },
      { mcpBridge: { ...config.mcpBridge, allowedConnectionIds: undefined } },
      { mcpBridge: { ...config.mcpBridge, token: '' } },
      { mcpBridge: { ...config.mcpBridge, cliToken:'' } },
      { mcpBridge: { ...config.mcpBridge, clients:undefined } },
    ]) {
      expectRejected(sealed({ config: { ...config, ...patch }, auditLogs: [] }));
    }
  });

  it('rejects the obsolete field-encrypted format and unprotected configuration', () => {
    const config = openStore().getConfig();
    const data = { config, auditLogs: [] };
    expectRejected(JSON.stringify({ version: 3, payload: JSON.stringify(data) }));
    expectRejected(JSON.stringify({ ...JSON.parse(sealed(data)), config }));
    config.profiles[0].apiKey = testCrypto(dir).encrypt('previous-secret');
    config.mcpBridge.cliToken = testCrypto(dir).encrypt(config.mcpBridge.cliToken)!;
    expectRejected(JSON.stringify({ version: 1, ...data }));
  });

  it('rejects an undecryptable payload without resetting any secrets', () => {
    openStore();
    expectRejected(JSON.stringify({ version: 3, payload: 'enc:safe:AA==' }));
  });
});

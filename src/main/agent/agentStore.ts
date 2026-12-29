import {currentFile,type PreparedChange} from '../sync/restoreBatch';
import crypto from 'node:crypto';
import {clientChange,validBridge} from '../mcp/clientPolicy';
import type {McpClientChange} from '../../shared/types/agent';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import type {
  AgentAuditEntry,
  AgentConfig,
  McpBridgeConfig,
  ModelProfile,
} from '../../shared/types/agent';
import { CryptoStore } from '../security/cryptoStore';

interface AgentData {
  config: AgentConfig;
  auditLogs: AgentAuditEntry[];
}

const MAX_AUDIT_ENTRIES = 500;
const FORMAT_VERSION = 3;

function validEndpoint(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password &&
      !url.search && !url.hash;
  } catch { return false; }
}

function isProfile(p: ModelProfile): boolean {
  return !!p && typeof p.id === 'string' && p.id.length > 0 &&
    ['deepseek-builtin', 'openai-compatible', 'anthropic'].includes(p.kind) &&
    typeof p.name === 'string' && typeof p.baseUrl === 'string' && typeof p.model === 'string' &&
    validEndpoint(p.baseUrl) && !('savedApiKey' in p) &&
    (p.apiKey === undefined || typeof p.apiKey === 'string') &&
    (p.temperature === undefined || Number.isFinite(p.temperature)) &&
    (p.maxTokens === undefined || Number.isFinite(p.maxTokens)) &&
    (p.isBuiltin === undefined || typeof p.isBuiltin === 'boolean');
}

function validateConfig(config: AgentConfig): void {
  const bridge = config?.mcpBridge;
  if (!config || !Array.isArray(config.profiles) || !config.profiles.every(isProfile) ||
      new Set(config.profiles.map((p) => p.id)).size !== config.profiles.length ||
      !config.profiles.some((p) => p.id === config.activeProfileId) ||
      !['ask', 'agent', 'auto'].includes(config.permissionMode) ||
      typeof config.schemaOnlyPrivacy !== 'boolean' || typeof config.offlineMode !== 'boolean' ||
      !validBridge(bridge)) {
    throw new Error('AI 模型或 MCP 配置格式无效。');
  }
}

function isAuditEntry(entry: AgentAuditEntry): boolean {
  return !!entry && typeof entry.id === 'string' && typeof entry.timestamp === 'string' &&
    typeof entry.toolName === 'string' && typeof entry.summary === 'string' &&
    (entry.connectionId === undefined || typeof entry.connectionId === 'string') &&
    (entry.connectionName === undefined || typeof entry.connectionName === 'string') &&
    (entry.mcpClientId===undefined || (typeof entry.mcpClientId==='string' && /^[0-9a-f-]{36}$/.test(entry.mcpClientId))) &&
    ['read', 'write'].includes(entry.risk) &&
    ['auto', 'approved', 'rejected', 'blocked'].includes(entry.decision) &&
    typeof entry.success === 'boolean' && Number.isFinite(entry.durationMs);
}

function createDefaultProfiles(): ModelProfile[] {
  return [
    {
      id: 'builtin-deepseek-chat',
      name: 'DeepSeek-V3（推荐）',
      kind: 'deepseek-builtin',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: '',
      model: 'deepseek-chat',
      temperature: 0.2,
      maxTokens: 4096,
      isBuiltin: true,
    },
    {
      id: 'builtin-deepseek-reasoner',
      name: 'DeepSeek-R1（深度推理）',
      kind: 'deepseek-builtin',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: '',
      model: 'deepseek-reasoner',
      temperature: 0.2,
      maxTokens: 4096,
      isBuiltin: true,
    },
    {
      id: 'xinchuang-mindie-default',
      name: '信创内网 · 昇腾 MindIE / vLLM',
      kind: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKey: '',
      model: 'DeepSeek-R1-Distill-Qwen-32B',
      temperature: 0.2,
      maxTokens: 4096,
      isBuiltin: true,
    },
  ];
}

export class AgentStore {
  private readonly filePath: string;
  private readonly crypto: CryptoStore;
  private cached?: AgentData;
  private modelChanges=0;
  get syncRevision(){return this.modelChanges;}

  constructor(baseDir: string, cryptoStore: CryptoStore) {
    this.filePath = path.join(baseDir, 'nexusdb-agent.json');
    this.crypto = cryptoStore;
    if (!fs.existsSync(baseDir)) {
      fs.mkdirSync(baseDir, { recursive: true });
    }
    if (fs.existsSync(this.filePath)) {
      this.cached = this.load();
    } else {
      const initial: AgentData = { config: this.defaultConfig(), auditLogs: [] };
      this.persist(initial);
      this.cached = initial;
    }
  }

  suspend(): void {
    this.cached = undefined;
  }

  private get data(): AgentData {
    if (this.crypto.status().locked) {
      this.suspend();
      throw new Error('应用已锁定。');
    }
    // Reopening a previously initialized store must never recreate a missing file.
    return this.cached ??= this.load();
  }

  private defaultMcpBridge(): McpBridgeConfig {
    return {
      enabled: false,
      port: 17654,
      cliToken: crypto.randomBytes(32).toString('hex'),
      clients: [],
      excludeProd: true,
      allowedConnectionIds: [],
    };
  }

  private defaultConfig(): AgentConfig {
    return {
      activeProfileId: 'builtin-deepseek-chat',
      profiles: createDefaultProfiles(),
      permissionMode: 'agent',
      schemaOnlyPrivacy: false,
      offlineMode: false,
      mcpBridge: this.defaultMcpBridge(),
    };
  }

  private load(): AgentData {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const { version, payload, ...other } = JSON.parse(raw);
      if (version !== FORMAT_VERSION || typeof payload !== 'string' || Object.keys(other).length) throw new Error();
      const plaintext = this.crypto.decrypt(payload);
      if (!plaintext) throw new Error();
      const { config, auditLogs, ...extra } = JSON.parse(plaintext);
      if (Object.keys(extra).length || !Array.isArray(auditLogs) || !auditLogs.every(isAuditEntry)) throw new Error();
      validateConfig(config);
      return { config, auditLogs };
    } catch {
      throw new Error('无法读取 nexusdb-agent.json，配置格式无效或凭据解密失败，原文件已保留。');
    }
  }

  private sealed(next: AgentData): string {
    // Protect the endpoint and credentials together so neither can be swapped on disk.
    const payload = this.crypto.encrypt(JSON.stringify(next));
    if (!payload) throw new Error('AI 配置加密失败。');
    return JSON.stringify({ version: FORMAT_VERSION, payload });
  }

  private persist(next: AgentData): void {
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, this.sealed(next), 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  /** Only model rows cross this boundary. The bridge, audit and active model stay local. */
  syncProfiles(){
    if(JSON.stringify(this.load())!==JSON.stringify(this.data))throw Error('AI 配置已变化，请重新载入工作台。');
    return this.data.config.profiles.map(p=>({...p}));
  }

  prepareProfiles(additions:ModelProfile[]):PreparedChange {
    const before=currentFile(this.filePath);
    const config={...this.data.config,profiles:[...this.syncProfiles(),...additions]};
    validateConfig(config);
    const next={...this.data,config};
    return {file:'nexusdb-agent.json',before,after:this.sealed(next),committed:()=>{
      this.cached=next;
      this.modelChanges++;
    }};
  }

  getConfig(): AgentConfig {
    const { config } = this.data;
    return {
      ...config,
      profiles: config.profiles.map((p) => ({ ...p })),
      mcpBridge: structuredClone(config.mcpBridge),
    };
  }

  publicConfig(): AgentConfig {
    const config = this.getConfig();
    config.profiles = config.profiles.map(({ apiKey, ...profile }) => ({
      ...profile,
      savedApiKey: !!apiKey?.trim(),
    }));
    return config;
  }

  /** Resolve an editor request for testing or saving, never for display. */
  resolveProfile(profile: ModelProfile): ModelProfile {
    const { savedApiKey, ...record } = profile;
    if (!isProfile(record) || (savedApiKey !== undefined && typeof savedApiKey !== 'boolean')) {
      throw new Error('模型配置或服务地址无效。');
    }
    const existing = this.data.config.profiles.find(p => p.id === record.id);
    const replacement = record.apiKey?.trim();
    if (savedApiKey) {
      if (replacement) throw new Error('请勿同时保留和替换 API Key。');
      if (!existing?.apiKey?.trim()) throw new Error('API Key 已不存在，请重新填写。');
      if (existing.baseUrl !== record.baseUrl || existing.kind !== record.kind) {
        throw new Error('服务地址或协议已变更，请重新填写或清除 API Key。');
      }
      return { ...record, apiKey: existing.apiKey };
    }
    if (!replacement && existing?.apiKey?.trim() && savedApiKey !== false) {
      throw new Error('请明确保留或清除已保存的 API Key。');
    }
    return { ...record, apiKey: replacement };
  }

  private commitConfig(config: AgentConfig): AgentConfig {
    validateConfig(config);
    this.persist({ ...this.data, config });
    if(config.profiles!==this.data.config.profiles)this.modelChanges++;
    this.data.config = config;
    return this.getConfig();
  }

  saveConfig(patch: Partial<AgentConfig>): AgentConfig {
    if ('profiles' in patch) throw new Error('请单独保存模型配置。');
    return this.commitConfig({
      ...this.data.config,
      ...patch,
      mcpBridge: patch.mcpBridge ? structuredClone(patch.mcpBridge) : this.data.config.mcpBridge,
    });
  }

  changeMcpClient(change:McpClientChange){
    const {mcpBridge}=this.getConfig();
    const receipt=clientChange(mcpBridge.clients,change);
    this.saveConfig({mcpBridge});
    return receipt;
  }

  regenerateCliToken(): AgentConfig {
    return this.saveConfig({
      mcpBridge: {
        ...this.data.config.mcpBridge,
        cliToken: crypto.randomBytes(32).toString('hex'),
      },
    });
  }

  saveProfile(profile: ModelProfile): AgentConfig {
    const record = this.resolveProfile({
      ...profile,
      id: profile.id || uuidv4(),
    });
    const profiles = [...this.data.config.profiles];
    const idx = profiles.findIndex((p) => p.id === record.id);
    if (idx >= 0) {
      profiles[idx] = record;
    } else {
      profiles.push(record);
    }
    return this.commitConfig({ ...this.data.config, profiles });
  }

  deleteProfile(profileId: string): AgentConfig {
    const remaining = this.data.config.profiles.filter((p) => p.id !== profileId);
    if (remaining.length === 0) {
      throw new Error('至少需要保留一个模型配置。');
    }
    const current = this.data.config;
    return this.commitConfig({
      ...current,
      profiles: remaining,
      activeProfileId: current.activeProfileId === profileId ? remaining[0].id : current.activeProfileId,
    });
  }

  getAuditLogs(): AgentAuditEntry[] {
    return [...this.data.auditLogs];
  }

  addAuditLog(entry: Omit<AgentAuditEntry, 'id' | 'timestamp'>): AgentAuditEntry {
    const record: AgentAuditEntry = {
      ...entry,
      id: uuidv4(),
      timestamp: new Date().toISOString(),
    };
    const auditLogs = [record, ...this.data.auditLogs].slice(0, MAX_AUDIT_ENTRIES);
    this.persist({ ...this.data, auditLogs });
    this.data.auditLogs = auditLogs;
    return record;
  }

  clearAuditLogs(): void {
    this.persist({ ...this.data, auditLogs: [] });
    this.data.auditLogs = [];
  }
}

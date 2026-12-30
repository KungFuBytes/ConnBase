import http from 'node:http';
import https from 'node:https';
import type { ModelProfile } from '../../shared/types/agent';

export interface LlmToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface LlmChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

export interface LlmStreamResult {
  content: string;
  reasoning: string;
  toolCalls: LlmToolCall[];
}

/** Includes time spent resolving and connecting. A silent or stalled provider must
 * still complete the task and release its abort listener. */
function sendChatRequest(req: http.ClientRequest, body: string, reject: (e: Error) => void,
  signal?: AbortSignal, timeoutMs = 120000) {
  const onAbort = () => { req.destroy(new Error('生成已手动停止')); };
  const deadline = setTimeout(() => req.destroy(new Error('模型请求超时')), timeoutMs);
  deadline.unref();
  req.once('close', () => {
    clearTimeout(deadline);
    signal?.removeEventListener('abort', onAbort);
  });
  req.on('error', reject);
  if (signal?.aborted) { onAbort(); return; }
  signal?.addEventListener('abort', onAbort, {once:true});
  req.end(body);
}

export function isPrivateOrLocalEndpoint(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    const host = u.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
    if (/^10\.\d+\.\d+\.\d+$/.test(host)) return true;
    if (/^192\.168\.\d+\.\d+$/.test(host)) return true;
    if (/^172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+$/.test(host)) return true;
    if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan')) return true;
    return false;
  } catch {
    return false;
  }
}

export function assertOfflinePolicy(baseUrl: string, offlineMode: boolean): void {
  if (offlineMode && !isPrivateOrLocalEndpoint(baseUrl)) {
    throw new Error(
      `信创纯离线隔离模式已启用，已拦截外网端点 (${baseUrl})。请切换为本地 GGUF、本机 Ollama 或内网私有化模型端点。`
    );
  }
}

function buildOpenAiUrl(baseUrl: string, suffix: string): string {
  const clean = baseUrl.replace(/\/+$/, '');
  if (clean.endsWith('/chat/completions')) return clean;
  return `${clean}${suffix}`;
}

/** Error bodies may echo authorization headers. Only surface status and local guidance. */
function acceptResponse(res: http.IncomingMessage, reject: (error: Error) => void): boolean {
  res.on('error', reject);
  const status = res.statusCode ?? 500;
  if (status >= 200 && status < 300) return true;
  const detail = status === 401 || status === 403 ? '请检查 API Key 和模型权限。'
    : status === 429 ? '请求过于频繁或额度不足。'
    : status >= 500 ? '请稍后重试。' : '请检查服务地址和模型配置。';
  res.resume();
  reject(new Error(`模型请求失败（HTTP ${status}），${detail}`));
  return false;
}

export async function testModelProfile(
  profile: ModelProfile,
  offlineMode: boolean
): Promise<{ success: boolean; latencyMs: number; message: string }> {
  const start = performance.now();
  try {
    assertOfflinePolicy(profile.baseUrl, offlineMode);

    if (!isPrivateOrLocalEndpoint(profile.baseUrl) && !profile.apiKey?.trim()) {
      throw new Error('请先填写有效的 API Key。');
    }

    await streamChatCompletion({
      profile: { ...profile, maxTokens: 32 },
      messages: [{ role: 'user', content: 'Reply with OK only.' }],
      tools: [],
      offlineMode,
    });
    return {
      success: true,
      latencyMs: Math.max(1, Math.round(performance.now() - start)),
      message: `模型连通正常 (${profile.model})`,
    };
  } catch (err) {
    return {
      success: false,
      latencyMs: Math.round(performance.now() - start),
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function streamChatCompletion(params: {
  profile: ModelProfile;
  messages: LlmChatMessage[];
  tools: LlmToolDefinition[];
  offlineMode: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  onToken?: (delta: string) => void;
  onReasoning?: (delta: string) => void;
}): Promise<LlmStreamResult> {
  const { profile, messages, tools, offlineMode, signal, onToken, onReasoning } = params;
  assertOfflinePolicy(profile.baseUrl, offlineMode);

  if (profile.kind === 'anthropic') {
    return streamAnthropic(params);
  }

  const endpoint = buildOpenAiUrl(profile.baseUrl, '/chat/completions');
  const parsed = new URL(endpoint);
  const transport = parsed.protocol === 'https:' ? https : http;

  const isReasoner = /reasoner|r1/i.test(profile.model);
  const payload: Record<string, unknown> = {
    model: profile.model,
    messages,
    stream: true,
    max_tokens: profile.maxTokens || 4096,
  };
  if (!isReasoner && profile.temperature !== undefined) {
    payload.temperature = profile.temperature;
  }
  if (tools.length > 0 && !/deepseek-reasoner/i.test(profile.model)) {
    payload.tools = tools;
    payload.tool_choice = 'auto';
  }

  const bodyStr = JSON.stringify(payload);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    'Content-Length': String(Buffer.byteLength(bodyStr, 'utf8')),
  };
  if (profile.apiKey && profile.apiKey.trim()) {
    headers.Authorization = `Bearer ${profile.apiKey.trim()}`;
  }

  return new Promise<LlmStreamResult>((resolve, reject) => {
    const req = transport.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        headers,
      },
      (res) => {
        if (!acceptResponse(res, reject)) return;

        let content = '';
        let reasoning = '';
        const toolMap = new Map<number, { id: string; name: string; arguments: string }>();
        let sseBuf = '';

        res.setEncoding('utf8').on('data', (chunk: string) => {
          sseBuf += chunk;
          const lines = sseBuf.split(/\r?\n/);
          sseBuf = lines.pop() ?? '';

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed || !trimmed.startsWith('data:')) continue;
            const dataStr = trimmed.slice(5).trim();
            if (dataStr === '[DONE]') continue;

            try {
              const evt = JSON.parse(dataStr) as {
                error?: unknown;
                choices?: Array<{
                  delta?: {
                    content?: string;
                    reasoning_content?: string;
                    tool_calls?: Array<{
                      index: number;
                      id?: string;
                      function?: { name?: string; arguments?: string };
                    }>;
                  };
                }>;
              };
              if (evt.error) {
                res.destroy(new Error('模型服务返回流式错误。'));
                return;
              }
              const delta = evt.choices?.[0]?.delta;
              if (!delta) continue;

              if (delta.reasoning_content) {
                reasoning += delta.reasoning_content;
                onReasoning?.(delta.reasoning_content);
              }
              if (delta.content) {
                content += delta.content;
                onToken?.(delta.content);
              }
              if (Array.isArray(delta.tool_calls)) {
                for (const tc of delta.tool_calls) {
                  const idx = tc.index ?? 0;
                  const entry = toolMap.get(idx) ?? {
                    id: tc.id || `call_${idx}_${Date.now()}`,
                    name: '',
                    arguments: '',
                  };
                  if (tc.id) entry.id = tc.id;
                  if (tc.function?.name) entry.name += tc.function.name;
                  if (tc.function?.arguments) entry.arguments += tc.function.arguments;
                  toolMap.set(idx, entry);
                }
              }
            } catch {
              // ignore partial/malformed SSE chunk
            }
          }
        });

        res.on('end', () => {
          const toolCalls = Array.from(toolMap.entries())
            .sort((a, b) => a[0] - b[0])
            .map(([, v]) => v)
            .filter((v) => v.name.length > 0);
          resolve({ content, reasoning, toolCalls });
        });
      }
    );
    sendChatRequest(req,bodyStr,reject,signal,params.timeoutMs);
  });
}

async function streamAnthropic(params: {
  profile: ModelProfile;
  messages: LlmChatMessage[];
  tools: LlmToolDefinition[];
  signal?: AbortSignal;
  timeoutMs?: number;
  onToken?: (delta: string) => void;
}): Promise<LlmStreamResult> {
  const { profile, messages, tools, signal, onToken } = params;
  const endpoint = `${profile.baseUrl.replace(/\/+$/, '')}/v1/messages`;
  const parsed = new URL(endpoint);
  const transport = parsed.protocol === 'https:' ? https : http;

  const systemText = messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content || '')
    .join('\n\n');

  const anthropicMsgs: Array<{ role: 'user' | 'assistant'; content: unknown }> = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      anthropicMsgs.push({
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: m.tool_call_id,
            content: m.content || '',
          },
        ],
      });
    } else if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
      const blocks: unknown[] = [];
      if (m.content) blocks.push({ type: 'text', text: m.content });
      for (const tc of m.tool_calls) {
        let inputObj: unknown = {};
        try {
          inputObj = JSON.parse(tc.function.arguments || '{}');
        } catch {
          inputObj = {};
        }
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.function.name, input: inputObj });
      }
      anthropicMsgs.push({ role: 'assistant', content: blocks });
    } else {
      anthropicMsgs.push({ role: m.role, content: m.content || '' });
    }
  }

  const payload: Record<string, unknown> = {
    model: profile.model,
    max_tokens: profile.maxTokens || 4096,
    system: systemText,
    messages: anthropicMsgs,
    stream: true,
  };
  if (tools.length > 0) {
    payload.tools = tools.map((t) => ({
      name: t.function.name,
      description: t.function.description,
      input_schema: t.function.parameters,
    }));
  }

  const bodyStr = JSON.stringify(payload);
  return new Promise<LlmStreamResult>((resolve, reject) => {
    const req = transport.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': profile.apiKey || '',
          'anthropic-version': '2023-06-01',
          'Content-Length': String(Buffer.byteLength(bodyStr, 'utf8')),
        },
      },
      (res) => {
        if (!acceptResponse(res, reject)) return;

        let content = '';
        const toolCalls: LlmToolCall[] = [];
        let activeTool: { id: string; name: string; arguments: string } | null = null;
        let initialInput = '';
        let sseBuf = '';

        res.setEncoding('utf8').on('data', (chunk: string) => {
          sseBuf += chunk;
          const lines = sseBuf.split(/\r?\n/);
          sseBuf = lines.pop() ?? '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            try {
              const evt = JSON.parse(trimmed.slice(5).trim());
              if (evt.type === 'error' || evt.error) {
                res.destroy(new Error('模型服务返回流式错误。'));
                return;
              }
              if (evt.type === 'content_block_start' && evt.content_block?.type === 'tool_use') {
                initialInput = JSON.stringify(evt.content_block.input) ?? '';
                activeTool = {
                  id: evt.content_block.id,
                  name: evt.content_block.name,
                  arguments: '',
                };
              } else if (evt.type === 'content_block_delta') {
                if (evt.delta?.type === 'text_delta' && evt.delta.text) {
                  content += evt.delta.text;
                  onToken?.(evt.delta.text);
                } else if (evt.delta?.type === 'input_json_delta' && activeTool) {
                  activeTool.arguments += evt.delta.partial_json || '';
                }
              } else if (evt.type === 'content_block_stop' && activeTool) {
                // An explicit empty object is a valid call. Missing input is not.
                toolCalls.push({...activeTool, arguments: activeTool.arguments || initialInput});
                activeTool = null;
              }
            } catch {
              // ignore
            }
          }
        });
        res.on('end', () => resolve({ content, reasoning: '', toolCalls }));
      }
    );
    sendChatRequest(req,bodyStr,reject,signal,params.timeoutMs);
  });
}

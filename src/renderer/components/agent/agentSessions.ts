import type {
  AgentContextHint, AgentMessage, AgentReadScope, AgentRunRequest, AgentStreamEvent, BinlogSnapshot,
} from '../../../shared/types/agent';

export interface AgentReadBinding {
  grant: string;
  scope: AgentReadScope;
  labels: string[];
}

export interface Conversation {
  id: string;
  draft: string;
  context?: AgentContextHint;
  messages: AgentMessage[];
  binlog?: BinlogSnapshot;
  panel?: import('../../../shared/types/pluginScript').PanelAiDraft & {expired?:boolean};
  comparison?: AgentReadBinding;
}

export interface ChatState {
  currentId: string;
  threads: Conversation[];
  run?: { id: string; threadId: string; assistantId: string };
}

export function newConversation(id: string, context?: AgentContextHint, draft = '', binlog?: BinlogSnapshot): Conversation {
  return { id, draft, context: binlog ? undefined : context, messages: [], binlog };
}

export function initialChat(id: string): ChatState {
  return { currentId: id, threads: [newConversation(id)] };
}

export function titleFor(thread: Conversation): string {
  if (thread.panel) return thread.panel.title;
  if (thread.binlog) return 'Binlog · ' + thread.binlog.file + ' @ ' + thread.binlog.position;
  return (thread.messages[0]?.content || thread.draft).trim().split('\n')[0].slice(0, 60) || '新对话';
}

// Send only completed exchanges from this conversation. Errors, partial responses,
// local tool results, reasoning and unsent drafts stay out of the model history.
export function messageHistory(thread: Conversation): AgentRunRequest['messages'] {
  const result: AgentRunRequest['messages'] = [];
  for (let index = 1; index < thread.messages.length; index += 2) {
    const question = thread.messages[index - 1];
    const reply = thread.messages[index];
    if (reply.streaming || reply.error || !reply.content.trim()) continue;
    result.push({ role: 'user', content: question.content }, { role: 'assistant', content: reply.content });
  }
  return [...result.slice(-12), { role: 'user', content: thread.draft.trim() }];
}

type Action =
  | { kind: 'new'; thread: Conversation }
  | { kind: 'compare'; id: string; comparison: AgentReadBinding }
  | { kind: 'revoke'; grant: string }
  | { kind: 'expirePanel'; id: string }
  | { kind: 'select'; id: string }
  | { kind: 'delete'; id: string; fallbackId: string }
  | { kind: 'draft'; draft: string }
  | { kind: 'context'; context?: AgentContextHint; id: string }
  | { kind: 'start'; runId: string; assistantId: string; userId: string; at: string }
  | { kind: 'stream'; event: AgentStreamEvent };

function streamReply(message: AgentMessage, event: AgentStreamEvent): AgentMessage {
  switch (event.type) {
    case 'token': return { ...message, content: message.content + event.delta };
    case 'reasoning': return { ...message, reasoning: (message.reasoning || '') + event.delta };
    case 'chart': return { ...message, charts: [...(message.charts || []), event.chart] };
    case 'tool-start':
    case 'tool-approval':
    case 'tool-end': {
      const calls = [...(message.toolCalls || [])];
      const index = calls.findIndex(c => c.id === event.toolCall.id);
      if (index < 0) calls.push(event.toolCall);
      else calls[index] = event.toolCall;
      return { ...message, toolCalls: calls };
    }
    case 'done':
    case 'error': {
      const error = event.type === 'error' ? event.message : undefined;
      return {
        ...message, streaming: false, error,
        content: event.type === 'done' ? event.finalText || message.content : message.content,
        toolCalls: message.toolCalls?.map(c => c.status === 'running' || c.status === 'awaiting-approval'
          ? { ...c, status: 'error', error: error || '任务已结束' } : c),
      };
    }
  }
}

export function chatReducer(state: ChatState, action: Action): ChatState {
  const active = state.threads.find(t => t.id === state.currentId)!;
  switch (action.kind) {
    case 'expirePanel':
      return {...state,threads:state.threads.map(t=>t.panel?.id===action.id?{...t,panel:{...t.panel,expired:true}}:t)};
    case 'revoke':
      return { ...state, threads: state.threads.map(t => t.comparison?.grant === action.grant
        ? { ...t, comparison: { ...t.comparison, grant: '' } } : t) };
    case 'compare': {
      if (state.run) return state;
      const thread = { ...newConversation(action.id), comparison: action.comparison };
      if (!active.messages.length && !active.context && !active.binlog && !active.comparison && !active.panel) {
        return { ...state, currentId: thread.id,
          threads: [{ ...thread, draft: active.draft }, ...state.threads.filter(t => t !== active)] };
      }
      return chatReducer(state, { kind: 'new', thread });
    }
    case 'new':
      return {
        ...state, currentId: action.thread.id,
        threads: [action.thread, ...state.threads.filter(t => t.messages.length || t.draft.trim() || t.binlog || t.comparison || t.panel)],
      };
    case 'select':
      return state.threads.some(t => t.id === action.id) ? { ...state, currentId: action.id } : state;
    case 'delete': {
      if (action.id === state.run?.threadId) return state;
      const threads = state.threads.filter(t => t.id !== action.id);
      if (!threads.length) return initialChat(action.fallbackId);
      return { ...state, threads, currentId: state.currentId === action.id ? threads[0].id : state.currentId };
    }
    case 'draft':
      return { ...state, threads: state.threads.map(t => t === active ? { ...t, draft: action.draft } : t) };
    case 'context':
      if (active.messages.length || active.binlog || active.comparison || active.panel || (active.draft.trim() && active.context?.connectionId)) {
        // Changing the target must never replay a different connection's conversation.
        return chatReducer(state, { kind: 'new', thread: newConversation(action.id, action.context) });
      }
      return { ...state, threads: state.threads.map(t => t === active ? { ...t, context: action.context } : t) };
    case 'start': {
      if (state.run || !active.draft.trim()) return state;
      const user: AgentMessage = {
        id: action.userId, role: 'user', content: active.draft.trim(), createdAt: action.at,
      };
      const assistant: AgentMessage = {
        id: action.assistantId, role: 'assistant', content: '', createdAt: action.at, streaming: true,
      };
      return {
        ...state, run: { id: action.runId, threadId: active.id, assistantId: assistant.id },
        threads: [{ ...active, draft: '', messages: [...active.messages, user, assistant] },
          ...state.threads.filter(t => t !== active)],
      };
    }
    case 'stream': {
      const { event } = action;
      const { run } = state;
      if (!run || event.runId !== run.id) return state;
      return {
        ...state, run: event.type === 'done' || event.type === 'error' ? undefined : run,
        threads: state.threads.map(t => t.id === run.threadId
          ? { ...t, messages: t.messages.map(m => m.id === run.assistantId ? streamReply(m, event) : m) }
          : t),
      };
    }
  }
}

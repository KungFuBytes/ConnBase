import { describe, expect, it } from 'vitest';
import {
  chatReducer, initialChat, messageHistory, newConversation,
} from '../src/renderer/components/agent/agentSessions';

function started() {
  const drafted = chatReducer(initialChat('a'), { kind: 'draft', draft: 'Inspect' });
  return chatReducer(drafted, {
    kind: 'start', runId: 'run1', assistantId: 'ai', userId: 'user', at: '2026-12-24',
  });
}

describe('ConnBase AI conversations', () => {
  it('keeps the handoff as an unsent draft and directs late events only to the originating thread', () => {
    const target = { connectionId: 'other', connectionName: 'Test' };
    const state = chatReducer(started(), { kind: 'new', thread: newConversation('b', target, 'Review') });
    const done = chatReducer(state, {
      kind: 'stream', event: { runId: 'run1', type: 'done', finalText: 'OK' },
    });
    expect(done.currentId).toBe('b');
    expect(done.threads[0]).toMatchObject({ draft: 'Review', messages: [], context: target });
    expect(done.threads[1].messages[1]).toMatchObject({ content: 'OK', streaming: false });
    expect(done.run).toBeUndefined();
    expect(messageHistory(done.threads[0])).toEqual([{ role: 'user', content: 'Review' }]);
  });

  it('isolates previous messages when changing the connection and refuses to delete a running thread', () => {
    const state = started();
    const next = chatReducer(state, { kind: 'context', context: { connectionId: 'prod' }, id: 'b' });
    expect(next.currentId).toBe('b');
    expect(next.threads[0].messages).toEqual([]);
    expect(chatReducer(next, { kind: 'delete', id: 'a', fallbackId: 'x' })).toBe(next);
    expect(chatReducer(next, { kind: 'select', id: 'a' }).threads[1]).toEqual(state.threads[0]);
  });

  it('invalidates approval controls on cancellation and omits partial replies when retrying', () => {
    const waiting = chatReducer(started(), {
      kind: 'stream', event: {
        type: 'tool-approval', runId: 'run1',
        toolCall: { id: 't', status: 'awaiting-approval', name: 'write', label: 'Write', args: {}, risk: 'write' },
      },
    });
    const aborted = chatReducer(waiting, {
      kind: 'stream', event: { type: 'error', runId: 'run1', message: 'Stopped' },
    });
    expect(aborted.threads[0].messages[1].toolCalls?.[0].status).toBe('error');
    const late = chatReducer(aborted, { kind: 'stream', event: { type: 'token', runId: 'run1', delta: 'late' } });
    expect(late).toBe(aborted);
    expect(messageHistory({ ...late.threads[0], draft: 'Again' })).toEqual([{ role: 'user', content: 'Again' }]);
  });
});

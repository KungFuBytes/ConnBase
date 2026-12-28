import type { AgentRunRequest, BinlogStats, ModelProfile } from '../types/agent';
import type { LocalTool } from '../types/localTools';

export const analysisQuestion = '请解释这些 Binlog 事件统计的含义，指出仍需核实的信息，并给出只读排查建议。';

export function toolRevision(tool: LocalTool): string {
  return JSON.stringify([tool.id, tool.version, tool.scriptHash, tool.filter]);
}

/** Whitelist scalar values twice, before IPC and again in the main process. */
export function binlogStats(input: BinlogStats): BinlogStats {
  const { scope, scanned, matched, partial, counts } = input;
  const { INSERT, UPDATE, DELETE } = counts;
  if ((scope !== 'range' && scope !== 'page') || typeof partial !== 'boolean' ||
      ![scanned, matched, INSERT, UPDATE, DELETE].every(n => Number.isSafeInteger(n) && n >= 0) ||
      matched > scanned || INSERT + UPDATE + DELETE > matched) {
    throw new Error('事件统计无效，请重新读取日志。');
  }
  return { scope, scanned, matched, counts: { INSERT, UPDATE, DELETE }, partial };
}

/** Use the same projection for preview and the outbound request. */
export function analysisMessages(input: BinlogStats, question: string) {
  const { scope, scanned, matched, partial, counts } = binlogStats(input);
  const summary = [
    'MySQL Binlog · ' + (scope === 'page' ? '单页' : '指定范围') + (partial ? ' · 仅部分结果' : ' · 本次读取完成'),
    '扫描事件 ' + scanned + '，匹配事件 ' + matched,
    '匹配事件中 INSERT ' + counts.INSERT + '、UPDATE ' + counts.UPDATE + '、DELETE ' + counts.DELETE,
  ].join('\n');
  return [
    { role: 'system' as const, content: '仅根据提供的脱敏统计解释日志。区分观察和推测，说明证据局限。事件数不能换算成变更行数，不得推测具体表、凭据或日志位置。只给出只读建议，不能调用工具。' },
    { role: 'user' as const, content: summary + '\n\n' + question.trim() },
  ];
}

export function requestForAnalysis(runId: string, profile: ModelProfile, input: BinlogStats, question: string): AgentRunRequest {
  const { id, baseUrl, model, kind } = profile;
  return {
    runId, profileId: id, messages: [{ role: 'user', content: question.trim() }],
    binlogAnalysis: { stats: binlogStats(input), recipient: { baseUrl, model, kind } },
  };
}

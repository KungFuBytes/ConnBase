import { ArrowUpRight, FileClock } from 'lucide-react';
import type { BinlogSnapshot } from '../../../shared/types/agent';
import { analysisMessages, toolRevision } from '../../../shared/utils/binlogAnalysis';
import { useAppStore } from '../../store/useAppStore';

function rangeText(source: BinlogSnapshot) {
  return source.file + ' · [' + source.position + ', ' + source.endPosition + ')';
}

/** Source links are local UI, never generated from untrusted model text. */
export function BinlogSource({ source }: { source: BinlogSnapshot }) {
  const conn = useAppStore(s => s.connections.find(c => c.id === source.connectionId));
  const tool = useAppStore(s => s.localTools.find(t => t.id === source.toolId));
  const open = useAppStore(s => s.openBinlog);
  const changed = !conn || conn.updatedAt !== source.connectionRevision || !tool ||
    toolRevision(tool) !== source.toolRevision;
  const location = { file:source.file, position:source.position,
    ...(source.scope === 'range' ? { endPosition:source.endPosition } : {}) };
  return <div className="cbai-source">
    <button className="cbai-link" disabled={changed}
      onClick={() => open(source.connectionId,source.toolId,location)}>
      <ArrowUpRight size={14}/>定位原日志 · {rangeText(source)}
    </button>
    {changed && <p className="cbai-muted">原连接或工具已变更，保留本次统计。请用当前配置重新读取。</p>}
  </div>;
}

export function BinlogFacts({ source }: { source: BinlogSnapshot }) {
  const conn = useAppStore(s => s.connections.find(c => c.id === source.connectionId));
  return <section aria-label="已读取的事实" className="cbai-facts">
    <div className="cbai-facts-title"><FileClock size={17}/><h2>已读取的事实</h2>
      <span>{source.scope === 'page' ? '单页' : '指定范围'}{source.partial ? ' · 仅部分结果' : ''}</span>
    </div>
    <p>{conn?.updatedAt === source.connectionRevision ? conn.name + ' · ' : ''}
      扫描 {source.scanned} 个事件，匹配 {source.matched} 个</p>
    <dl>{(['INSERT','UPDATE','DELETE'] as const).map(op =>
      <div key={op}><dt>{op}</dt><dd>{source.counts[op]}</dd></div>)}</dl>
    <p className="cbai-muted">统计单位为事件。单个事件可能涉及多行，无法据此确定受影响的行数。</p>
    <BinlogSource source={source}/>
  </section>;
}

export function BinlogPreview({ source, question }: { source: BinlogSnapshot; question: string }) {
  const [instructions, content] = analysisMessages(source,question);
  return <>
    <h3>本地日志范围 · 不发送</h3>
    <p>{rangeText(source)} · 包含起点，不含终点</p>
    <h3>发送内容</h3>
    <p className="cbai-muted">仅发送下方统计、当前问题和分析规则。请检查手动输入的敏感内容。</p>
    <pre data-testid="binlog-user-content">{content.content}</pre>
    <details><summary>查看分析规则</summary><pre>{instructions.content}</pre></details>
    <p className="cbai-muted">不会自动附带连接信息、库表名、SQL、日志原文或对话历史。本次禁用所有工具。</p>
  </>;
}

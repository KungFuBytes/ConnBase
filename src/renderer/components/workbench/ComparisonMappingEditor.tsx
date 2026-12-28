import { useLayoutEffect, useRef, useState } from 'react';
import type {
  ComparisonColumn, ComparisonMapping, ComparisonMappingChoices, ComparisonSummary,
} from '../../../shared/types/rowComparison';
import { Alert, Button, DialogBody, DialogFooter, Select } from '../../design-system';

type CustomMapping = Extract<ComparisonMapping, { kind: 'pairs' }>;
type Mode = CustomMapping['key'];
const present = (v: unknown) => typeof v === 'string' && !!v.trim();
const compatible = (a: ComparisonColumn, b: ComparisonColumn) =>
  a.primaryKey === b.primaryKey && a.type.trim().toLowerCase() === b.type.trim().toLowerCase();
const columns = (all: ComparisonColumn[], mode: Mode) =>
  mode === 'primary' ? all : all.filter(c => !c.primaryKey);

export function validMappingChoices(source: ComparisonMappingChoices) {
  return present(source.stamp) && [source.left, source.right].every(side =>
    Array.isArray(side) && side.length > 0 && side.every(col => col && present(col.name) &&
      present(col.type) && typeof col.primaryKey === 'boolean') &&
    new Set(side.map(col => col.name)).size === side.length);
}

export function matchesMapping(report: ComparisonSummary, expected: ComparisonMapping) {
  const actual = report.mapping;
  if (expected.kind === 'names') return actual?.kind === 'names';
  if (actual?.kind !== 'pairs' || actual.stamp !== expected.stamp || actual.key !== expected.key ||
      !Array.isArray(actual.pairs) || actual.pairs.length !== expected.pairs.length ||
      report.excluded.length || report.match.kind !== expected.key) return false;
  const names = new Set([...report.keys, ...report.fields, ...report.ignored]);
  return expected.pairs.length === names.size && expected.pairs.every(({ left, right }, i) =>
    actual.pairs[i]?.left === left && actual.pairs[i].right === right && names.has(left));
}

interface Props {
  source: ComparisonMappingChoices;
  mapping: ComparisonMapping;
  mode: Mode;
  left: string;
  right: string;
  cancel: () => void;
  apply: (next: CustomMapping) => void;
}

export function ComparisonMappingEditor({ source, mapping, mode, left, right, cancel, apply }: Props) {
  const [key, setKey] = useState(mode);
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => { heading.current?.focus(); }, []);
  const stale = mapping.kind === 'pairs' && mapping.stamp !== source.stamp;
  function suggestions(key: Mode) {
    const targets = new Map(columns(source.right, key).map(col => [col.name, col]));
    const defaults = new Map<string, string>();
    for (const col of columns(source.left, key)) {
      const target = targets.get(col.name);
      if (target && compatible(col, target)) defaults.set(col.name, target.name);
    }
    return defaults;
  }
  const [selection, setSelection] = useState(() => mapping.kind === 'pairs' && !stale
    ? new Map(mapping.pairs.map(p => [p.left, p.right])) : suggestions(key));
  const from = columns(source.left, key);
  const to = columns(source.right, key);
  const chosen = new Set(selection.values());
  const pairs = from.map(col => ({ left: col.name, right: selection.get(col.name) ?? '' }));
  const primaryCount = (side: ComparisonColumn[]) => side.filter(c => c.primaryKey).length;
  const error = !primaryCount(source.left) || !primaryCount(source.right) ? '两表均需主键。' :
    from.length !== to.length ? '两侧参与映射的列数不同。' :
    !from.length ? '两侧没有可映射的非主键列。' :
    key === 'primary' && primaryCount(from) !== primaryCount(to) ? '两表主键列数必须相同。' : '';
  const complete = !error && chosen.size === from.length && from.every((col, i) =>
    to.some(target => target.name === pairs[i].right && compatible(col, target)));

  return <>
    <DialogBody>
      <div className="cbui-stack text-xs break-all">
        <h3 tabIndex={-1} ref={heading} className="font-semibold text-sm">字段映射</h3>
        <div className="space-y-1">
          <p>左方 · {left}</p>
          <p>右方 · {right}</p>
        </div>
        <div className="cbui-row">
          <Select size="sm" aria-label="映射匹配方式" className="max-w-44" value={key}
            onChange={e => {
              const mode = e.target.value as Mode;
              setKey(mode);
              setSelection(suggestions(mode));
            }}>
            <option value="primary">按主键映射</option>
            <option value="unique">按业务键映射</option>
          </Select>
          <span>左方 {from.length} 列 · 右方 {to.length} 列 · 已对应 {chosen.size} 列</span>
        </div>
        <p>{key === 'primary' ? '完整映射两侧所有列，主键只对应主键。'
          : '两侧主键均不参与，请映射全部非主键列。应用后需加载并选择业务键。'}
          每列只能使用一次。切换方式会重置选择，只预选同名同类型的列。</p>
        {stale && <Alert tone="warning">表结构已变化，请重新核对映射。</Alert>}
        {error && <Alert tone="danger">{error}请调整映射方式或返回选表。</Alert>}
        <table className="cbui-table table-fixed" aria-label="字段映射">
          <thead><tr><th className="w-2/5">左方列</th><th>右方列</th></tr></thead>
          <tbody>{from.map(col => {
            const candidates = to.filter(target => compatible(col, target));
            const value = selection.get(col.name) ?? '';
            return <tr key={col.name}>
              <td>
                <div className="font-mono-code">{col.name}</div>
                <div className="text-[var(--cb-secondary)]">{col.type}{col.primaryKey && ' · 主键'}</div>
              </td>
              <td>
                {candidates.length ? <Select size="sm" className="w-full min-w-0" aria-label={'右方列 ' + col.name}
                  value={value} onChange={e => {
                    const next = new Map(selection);
                    if (e.target.value) next.set(col.name, e.target.value); else next.delete(col.name);
                    setSelection(next);
                  }}>
                  <option value="">请选择对应列</option>
                  {candidates.map(c => <option key={c.name} value={c.name} disabled={value !== c.name && chosen.has(c.name)}>
                    {c.name} · {c.type}{c.primaryKey && ' · 主键'}
                  </option>)}
                </Select> : <span className="text-[var(--cb-danger)]">没有类型和主键属性相同的列</span>}
                {value && <div className="font-mono-code mt-1">{col.name} → {value}</div>}
              </td>
            </tr>;
          })}</tbody>
        </table>
        <p className="text-[var(--cb-secondary)]">应用后会清空原匹配键、忽略列、差异和勾选。</p>
      </div>
    </DialogBody>
    <DialogFooter>
      <Button onClick={cancel}>取消映射</Button>
      <Button variant="primary" disabled={!complete}
        onClick={() => complete && apply({ kind: 'pairs', key, stamp: source.stamp, pairs })}>应用映射</Button>
    </DialogFooter>
  </>;
}

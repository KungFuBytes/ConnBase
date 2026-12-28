import { useMemo } from 'react';
import {
  schemaTableLimit, type DeploymentReport, type DeploymentStatus, type DeploymentTable, type SchemaPair,
} from '../../../shared/types/schemaDeployment';
import { Alert, Button, Field, Select } from '../../design-system';
import { sameTable, type DiffTable } from './tableStructureDiff';

interface PairsProps {
  pairs: SchemaPair[];
  sourceTables: DiffTable[];
  targetTables: DiffTable[];
  update: (pairs: SchemaPair[]) => void;
}

function uniqueNames(scope: DiffTable, tables: DiffTable[]) {
  const names = new Map<string, number>();
  for (const t of tables) if (t.database === scope.database && t.schema === scope.schema)
    names.set(t.table, (names.get(t.table) ?? 0) + 1);
  return [...names.keys()].filter(n => names.get(n) === 1);
}

export function DeploymentPairs({ pairs, sourceTables, targetTables, update }: PairsProps) {
  const { source, target } = pairs[0];
  const sources = useMemo(() => uniqueNames(source, sourceTables), [source, sourceTables]);
  const targets = useMemo(() => uniqueNames(target, targetTables), [target, targetTables]);
  const used = pairs.flatMap(p => [p.source, p.target]);
  const available = (base: DiffTable, names: string[], self?: DiffTable) =>
    names.filter(table => !used.some(t => t !== self && sameTable(t, { ...base, table })));
  const pending = pairs.some(p => !p.source.table || !p.target.table);
  const sameScope = sameTable(source, { ...target, table: source.table });
  const canAdd = !pending && pairs.length < schemaTableLimit &&
    available(source, sources).length > (sameScope ? 1 : 0) && available(target, targets).length > 0;
  return <div className="space-y-2">
    <div className="cbui-row">
      <strong>部署范围 · {pairs.length} / {schemaTableLimit} 对表</strong>
      <span className="text-xs text-[var(--cb-secondary)]">仅限两侧当前库和 Schema，每张表限选一次。</span>
      {canAdd && <Button size="sm" onClick={() => update([...pairs, {
        source: { ...source, table: '' }, target: { ...target, table: '' },
      }])}>添加表对</Button>}
    </div>
    {pairs.slice(1).map(({ source: from, target: to }, index) => {
      const position = index + 1;
      const options = available(target, targets, to);
      const replace = (left: string, right: string) => update(pairs.map((pair, i) => i !== position ? pair : {
        source: { ...source, table: left }, target: { ...target, table: right },
      }));
      return <div key={position} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] gap-2 items-end">
        <Field label={'参考表 ' + (position + 1) + ' *'}>
          <Select size="sm" value={from.table} onChange={e => {
            const name = e.target.value;
            replace(name, options.includes(name) && !sameTable({ ...source, table: name }, { ...target, table: name }) ? name : '');
          }}>
            <option value="">请选择</option>
            {available(source, sources, from).map(n => <option key={n} value={n}>{n}</option>)}
          </Select>
        </Field>
        <Field label={'目标表 ' + (position + 1) + ' *'}>
          <Select size="sm" value={to.table} disabled={!from.table} onChange={e => replace(from.table, e.target.value)}>
            <option value="">请选择</option>
            {options.map(n => <option key={n} value={n}>{n}</option>)}
          </Select>
        </Field>
        <Button size="sm" aria-label={'移除表对 ' + (position + 1)} onClick={() => update(pairs.filter((_, i) => i !== position))}>移除</Button>
      </div>;
    })}
    {pending && <p>请选齐参考表和目标表后重新预览。</p>}
  </div>;
}

const stepKind = { column: '新增列', index: '新建索引' };

export function DeploymentChoices({ table, selected, toggle }: {
  table: DeploymentTable; selected: Set<string>; toggle?: (id: string) => void;
}) {
  const names = new Map(table.steps.map(s => [s.id, s.name]));
  return <section className="space-y-1">
    <strong>{table.sourceTable} → {table.targetTable}</strong>
    {toggle && table.blocked.map((reason, i) => <p key={i} className="text-xs text-[var(--cb-warning)]">无法部署 · {reason}</p>)}
    {!table.steps.length && <p className="text-[var(--cb-secondary)]">此表没有可部署的变更。</p>}
    {!!table.steps.length && <table className="cbui-table table-fixed" aria-label={'变更步骤 ' + table.targetTable}>
      <thead><tr><th className="w-2/5">变更与前置步骤</th><th>执行顺序与 SQL</th></tr></thead>
      <tbody>{table.steps.map(s => {
        const missing = s.dependsOn.filter(id => !selected.has(id));
        const label = stepKind[s.kind] + ' ' + s.name;
        return <tr key={s.id} aria-selected={toggle && selected.has(s.id)}>
          <td>
            {toggle ? <label className="flex items-start gap-2">
              <input type="checkbox" className="mt-0.5" checked={selected.has(s.id)} disabled={!!missing.length}
                aria-label={table.targetTable + ' · ' + label} onChange={() => toggle(s.id)} />
              {label}
            </label> : label}
            {!!s.dependsOn.length && <p className="text-xs text-[var(--cb-secondary)]">
              {missing.length ? '请先勾选 ' : '依赖 '}{(missing.length ? missing : s.dependsOn).map(id => names.get(id)).join('、')}
            </p>}
          </td>
          <td className="select-text whitespace-pre-wrap font-mono-code">{s.sql}</td>
        </tr>;
      })}</tbody>
    </table>}
  </section>;
}

export const statusText: Record<DeploymentStatus, string> = {
  applied: '已生效', failed: '失败', 'rolled-back': '已回滚', unknown: '结果未知', 'not-run': '未执行',
};

export function DeploymentResults({ report }: { report: DeploymentReport }) {
  const applied = report.steps.filter(s => s.status === 'applied').length;
  const unknown = report.steps.some(s => s.status === 'unknown');
  return <>
    <Alert tone={unknown ? 'danger' : applied === report.steps.length ? 'success' : 'warning'}>
      已生效 {applied} / {report.steps.length} 步 · {report.message}
      {unknown && ' 请回查目标表，勿重复提交。'}
    </Alert>
    <table className="cbui-table table-fixed" aria-label="逐步部署结果">
      <thead><tr><th>目标表</th><th>变更</th><th>结果</th></tr></thead>
      <tbody>{report.steps.map((s, i) => <tr key={i}>
        <td>{s.targetTable}</td><td>{stepKind[s.kind]} {s.name}</td><td>{statusText[s.status]}</td>
      </tr>)}</tbody>
    </table>
    <p className="text-xs text-[var(--cb-secondary)]">{new Date(report.completedAt).toLocaleString('zh-CN')} · 审计记录包含对象名称，导出后请妥善保管。</p>
  </>;
}

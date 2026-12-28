import React, { useId, useState } from 'react';
import { Download } from 'lucide-react';
import type { DbType } from '../../../shared/types/connection';
import type { DatasetExportRequest, ExportFilter, ExportFormat } from '../../../shared/types/workspace';
import { formatError } from '../../../shared/utils/formatters';
import { isSqlDb } from '../../../shared/utils/sqlUtils';
import { Alert, Button, Dialog, DialogBody, DialogFooter, Field, Select } from '../../design-system';
import { getApi } from '../../services/api';
import { useAppStore } from '../../store/useAppStore';

interface ExportModalProps {
  open: boolean;
  connectionId: string;
  dbType: DbType;
  database: string;
  schema?: string;
  tableOrCollection: string;
  currentRows?: Record<string, unknown>[];
  selectedRows?: Record<string, unknown>[];
  matching?: ExportFilter;
  allowWholeTable?: boolean;
  onClose: () => void;
}

// Mount a fresh choice each time. A previous whole-table export is never a default.
export const ExportModal = (props: ExportModalProps) => props.open ? <ExportDialog {...props} /> : null;

function ExportDialog({
  connectionId, dbType, database, schema, tableOrCollection, currentRows, selectedRows,
  matching, allowWholeTable = true, onClose,
}: ExportModalProps) {
  const pushToast = useAppStore(s => s.pushToast);
  const [format, setFormat] = useState<ExportFormat>(isSqlDb(dbType) ? 'csv' : 'json');
  const [scope, setScope] = useState<DatasetExportRequest['scope']>(selectedRows?.length ? 'selected' : 'page');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const name = useId();
  const choices: { scope: DatasetExportRequest['scope']; label: string; count?: number }[] = [
    { scope: 'page', label: allowWholeTable ? '当前页' : '当前结果集', count: currentRows?.length ?? 0 },
  ];
  if (selectedRows) choices.unshift({ scope: 'selected', label: '选中行', count: selectedRows.length });
  if (allowWholeTable && matching) choices.push({ scope: 'matching', label: '全部匹配行', count: matching.totalRows });
  if (allowWholeTable) choices.push({
    scope: 'table',
    label: isSqlDb(dbType) ? '整表（忽略筛选）' : dbType === 'mongodb' ? '整个集合（忽略筛选）' : '整个索引（忽略筛选）',
  });
  const choice = choices.find(c => c.scope === scope);

  async function handleExport() {
    if (busy || !choice || choice.count === 0) return;
    const base = { connectionId, dbType, database, schema, tableOrCollection, format };
    const request: DatasetExportRequest = scope === 'table' ? { ...base, scope }
      : scope === 'matching' ? { ...base, scope, filter: matching! }
      : { ...base, scope, rows: (scope === 'selected' ? selectedRows : currentRows)! };
    setBusy(true);
    setError('');
    try {
      const res = await getApi().io.exportData(request);
      if (res.canceled) return;
      if (!res.success) throw new Error(res.error || '导出失败，请检查文件路径。');
      pushToast({ level: 'success', title: `已导出${choice.label} · ${res.rowCount} 行`, detail: res.filePath });
      onClose();
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open title={`导出数据 · ${tableOrCollection}`} description={[database, schema].filter(Boolean).join(' / ')}
      icon={<Download size={16} />} onClose={() => { if (!busy) onClose(); }}>
      <DialogBody>
        <div className="cbui-stack text-[13px]">
          <Field label="导出格式">
            <Select value={format} disabled={busy} onChange={e => setFormat(e.target.value as ExportFormat)}>
              <option value="csv">CSV</option>
              <option value="json">JSON</option>
              {isSqlDb(dbType) && <option value="sql">SQL</option>}
            </Select>
          </Field>
          <fieldset disabled={busy} className="space-y-2">
            <legend className="cbui-label mb-2">数据范围</legend>
            {choices.map(c => (
              <label key={c.scope} className="cbui-row">
                <input type="radio" name={name} value={c.scope} checked={scope === c.scope}
                  className="accent-[var(--cb-primary)]" onChange={() => { setScope(c.scope); setError(''); }} />
                {c.label}{c.count !== undefined && `（${c.count} 行）`}
              </label>
            ))}
          </fieldset>
          {scope === 'matching' && matching && <pre className="cbui-code">WHERE {matching.whereClause}</pre>}
          {(scope === 'matching' || scope === 'table') && <Alert>将重新查询并在内存中加载全部结果。数据量大时请缩小筛选范围。</Alert>}
          {choice?.count === 0 && <Alert>此范围没有数据，请调整筛选或选择其他范围。</Alert>}
          {error && <Alert tone="danger">{error}</Alert>}
        </div>
      </DialogBody>
      <DialogFooter>
        <Button onClick={onClose} disabled={busy}>取消</Button>
        <Button variant="primary" onClick={handleExport} busy={busy} disabled={!choice || choice.count === 0}>
          {busy ? '正在导出…' : '选择路径并导出'}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

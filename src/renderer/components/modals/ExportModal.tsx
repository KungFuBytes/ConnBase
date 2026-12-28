import React, { useState } from 'react';
import { Download, Loader2, X } from 'lucide-react';
import type { DbType } from '../../../shared/types/connection';
import type { ExportFormat } from '../../../shared/types/workspace';
import { isSqlDb } from '../../../shared/utils/sqlUtils';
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
  allowWholeTable?: boolean;
  onClose: () => void;
}

export const ExportModal: React.FC<ExportModalProps> = ({
  open,
  connectionId,
  dbType,
  database,
  schema,
  tableOrCollection,
  currentRows,
  allowWholeTable = true,
  onClose,
}) => {
  const pushToast = useAppStore((s) => s.pushToast);
  const [format, setFormat] = useState<ExportFormat>('csv');
  const [exportWholeTable, setExportWholeTable] = useState(
    allowWholeTable && (!currentRows || currentRows.length === 0)
  );
  const [busy, setBusy] = useState(false);

  if (!open) return null;

  const formats: ExportFormat[] = isSqlDb(dbType) ? ['csv', 'json', 'sql'] : ['json', 'csv'];

  const handleExport = async () => {
    setBusy(true);
    try {
      const res = await getApi().io.exportData({
        connectionId,
        dbType,
        database,
        schema,
        tableOrCollection,
        format,
        rows: exportWholeTable ? undefined : currentRows,
        exportWholeTable,
      });
      if (res.canceled) return;
      if (res.success) {
        pushToast({
          level: 'success',
          title: `导出成功 (${res.rowCount ?? 0} 行)`,
          detail: res.filePath,
        });
        onClose();
      } else {
        pushToast({ level: 'error', title: '导出失败', detail: res.error });
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-sm p-4">
      <div className="w-full max-w-md rounded-xl border border-[var(--cb-border-strong)] bg-[var(--cb-panel)] shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--cb-border)] bg-[var(--cb-sidebar)]">
          <div className="flex items-center gap-2 text-xs font-semibold">
            <Download className="w-4 h-4 text-sky-400" />
            导出数据 · {tableOrCollection}
          </div>
          <button onClick={onClose} className="p-1 text-[var(--cb-muted)] hover:text-[var(--cb-text)]">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 space-y-4">
          <div className="space-y-1.5">
            <label className="text-[11px] font-medium text-[var(--cb-secondary)]">导出格式</label>
            <div className="grid grid-cols-3 gap-2">
              {formats.map((f) => (
                <button
                  key={f}
                  onClick={() => setFormat(f)}
                  className={`py-2 rounded-lg border text-xs font-semibold uppercase transition-colors ${
                    format === f
                      ? 'border-brand-500 bg-brand-500/15 text-[var(--cb-accent)]'
                      : 'border-[var(--cb-border)] hover:border-[var(--cb-border-strong)] text-[var(--cb-secondary)]'
                  }`}
                >
                  {f}
                </button>
              ))}
            </div>
          </div>

          {allowWholeTable && currentRows && currentRows.length > 0 && (
            <div className="space-y-1.5">
              <label className="text-[11px] font-medium text-[var(--cb-secondary)]">数据范围</label>
              <div className="space-y-1.5 text-xs">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    checked={!exportWholeTable}
                    onChange={() => setExportWholeTable(false)}
                    className="accent-brand-500"
                  />
                  <span>仅导出当前结果集 ({currentRows.length} 行)</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    checked={exportWholeTable}
                    onChange={() => setExportWholeTable(true)}
                    className="accent-brand-500"
                  />
                  <span>导出整张表 / 集合全量数据</span>
                </label>
              </div>
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 px-4 py-3 border-t border-[var(--cb-border)] bg-[var(--cb-sidebar)]">
          <button
            onClick={onClose}
            className="px-3 py-1.5 text-xs rounded-md text-[var(--cb-secondary)] hover:bg-[var(--cb-hover)]"
          >
            取消
          </button>
          <button
            onClick={handleExport}
            disabled={busy}
            className="flex items-center gap-1.5 px-4 py-1.5 text-xs font-semibold rounded-md bg-[var(--cb-primary)] hover:bg-[var(--cb-primary-hover)] text-white disabled:opacity-50"
          >
            {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
            选择路径并导出
          </button>
        </div>
      </div>
    </div>
  );
};

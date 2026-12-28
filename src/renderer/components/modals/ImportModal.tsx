import React, { useState } from 'react';
import { Loader2, Upload, X } from 'lucide-react';
import type { DbType } from '../../../shared/types/connection';
import type { ImportFormat } from '../../../shared/types/workspace';
import { isSqlDb } from '../../../shared/utils/sqlUtils';
import { getApi } from '../../services/api';
import { useAppStore } from '../../store/useAppStore';

interface ImportModalProps {
  open: boolean;
  connectionId: string;
  dbType: DbType;
  database: string;
  schema?: string;
  tableOrCollection: string;
  onImported: () => void;
  onClose: () => void;
}

export const ImportModal: React.FC<ImportModalProps> = ({
  open,
  connectionId,
  dbType,
  database,
  schema,
  tableOrCollection,
  onImported,
  onClose,
}) => {
  const pushToast = useAppStore((s) => s.pushToast);
  const [format, setFormat] = useState<ImportFormat>(isSqlDb(dbType) ? 'csv' : 'json');
  const [busy, setBusy] = useState(false);

  if (!open) return null;

  const formats: ImportFormat[] = isSqlDb(dbType) ? ['csv', 'json', 'sql'] : ['json', 'csv'];

  const handleImport = async () => {
    setBusy(true);
    try {
      const res = await getApi().io.importData({
        connectionId,
        dbType,
        database,
        schema,
        tableOrCollection,
        format,
      });
      if (res.canceled) return;
      if (res.success) {
        pushToast({
          level: 'success',
          title: `导入完成 (${res.importedCount ?? 0} 条记录)`,
          detail: res.filePath,
        });
        onImported();
        onClose();
      } else {
        pushToast({ level: 'error', title: '导入失败', detail: res.error });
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
            <Upload className="w-4 h-4 text-emerald-400" />
            导入数据到 {tableOrCollection}
          </div>
          <button onClick={onClose} className="p-1 text-[var(--cb-muted)] hover:text-[var(--cb-text)]">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 space-y-4">
          <div className="space-y-1.5">
            <label className="text-[11px] font-medium text-[var(--cb-secondary)]">源文件格式</label>
            <div className="grid grid-cols-3 gap-2">
              {formats.map((f) => (
                <button
                  key={f}
                  onClick={() => setFormat(f)}
                  className={`py-2 rounded-lg border text-xs font-semibold uppercase transition-colors ${
                    format === f
                      ? 'border-emerald-500 bg-emerald-500/15 text-emerald-300'
                      : 'border-[var(--cb-border)] hover:border-[var(--cb-border-strong)] text-[var(--cb-secondary)]'
                  }`}
                >
                  {f}
                </button>
              ))}
            </div>
          </div>

          <p className="text-[11px] text-[var(--cb-secondary)] leading-relaxed">
            {format === 'csv'
              ? '首行将作为列名映射字段，数据将以事务批量写入目标表。'
              : format === 'json'
                ? '支持 JSON 对象数组 [...] 或单个 JSON 对象，自动按字段名插入。'
                : '将依次执行 SQL 文件中的所有语句（如 INSERT / CREATE 脚本）。'}
          </p>
        </div>

        <div className="flex justify-end gap-2 px-4 py-3 border-t border-[var(--cb-border)] bg-[var(--cb-sidebar)]">
          <button
            onClick={onClose}
            className="px-3 py-1.5 text-xs rounded-md text-[var(--cb-secondary)] hover:bg-[var(--cb-hover)]"
          >
            取消
          </button>
          <button
            onClick={handleImport}
            disabled={busy}
            className="flex items-center gap-1.5 px-4 py-1.5 text-xs font-semibold rounded-md bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-50"
          >
            {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}
            选择文件并导入
          </button>
        </div>
      </div>
    </div>
  );
};

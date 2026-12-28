import React, { useState } from 'react';
import { Bookmark, X } from 'lucide-react';
import { v4 as uuidv4 } from 'uuid';
import type { DbType } from '../../../shared/types/connection';
import { useAppStore } from '../../store/useAppStore';

interface SaveSnippetModalProps {
  open: boolean;
  dbType: DbType;
  connectionId?: string;
  database?: string;
  content: string;
  onClose: () => void;
}

export const SaveSnippetModal: React.FC<SaveSnippetModalProps> = ({
  open,
  dbType,
  connectionId,
  database,
  content,
  onClose,
}) => {
  const saveSnippet = useAppStore((s) => s.saveSnippet);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');

  if (!open) return null;

  const handleSave = async () => {
    if (!title.trim()) return;
    const now = new Date().toISOString();
    await saveSnippet({
      id: uuidv4(),
      title: title.trim(),
      description: description.trim() || undefined,
      dbType,
      connectionId,
      database,
      content,
      tags: [],
      createdAt: now,
      updatedAt: now,
    });
    setTitle('');
    setDescription('');
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-sm p-4">
      <div className="w-full max-w-md rounded-xl border border-[var(--cb-border-strong)] bg-[var(--cb-panel)] shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--cb-border)] bg-[var(--cb-sidebar)]">
          <div className="flex items-center gap-2 text-xs font-semibold">
            <Bookmark className="w-4 h-4 text-[var(--cb-accent)]" />
            收藏常用查询
          </div>
          <button onClick={onClose} className="p-1 text-[var(--cb-muted)] hover:text-[var(--cb-text)]">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 space-y-3">
          <div>
            <label className="block text-[11px] text-[var(--cb-secondary)] mb-1">标题</label>
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="例如：月度活跃订单统计"
              autoFocus
              className="w-full px-3 py-1.5 text-xs rounded-md bg-[var(--cb-input)] border border-[var(--cb-border)] focus:border-brand-500 outline-none"
            />
          </div>
          <div>
            <label className="block text-[11px] text-[var(--cb-secondary)] mb-1">备注说明（可选）</label>
            <input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="用途说明..."
              className="w-full px-3 py-1.5 text-xs rounded-md bg-[var(--cb-input)] border border-[var(--cb-border)] focus:border-brand-500 outline-none"
            />
          </div>
          <pre className="p-2.5 rounded-md bg-[var(--cb-canvas)] border border-[var(--cb-border)] font-mono-code text-[11px] text-[var(--cb-secondary)] max-h-36 overflow-auto whitespace-pre-wrap">
            {content}
          </pre>
        </div>

        <div className="flex justify-end gap-2 px-4 py-3 border-t border-[var(--cb-border)] bg-[var(--cb-sidebar)]">
          <button
            onClick={onClose}
            className="px-3 py-1.5 text-xs rounded-md text-[var(--cb-secondary)] hover:bg-[var(--cb-hover)]"
          >
            取消
          </button>
          <button
            onClick={handleSave}
            disabled={!title.trim()}
            className="px-4 py-1.5 text-xs font-semibold rounded-md bg-[var(--cb-primary)] hover:bg-[var(--cb-primary-hover)] text-white disabled:opacity-40"
          >
            保存收藏
          </button>
        </div>
      </div>
    </div>
  );
};

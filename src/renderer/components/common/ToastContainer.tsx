import React from 'react';
import { AlertCircle, CheckCircle2, Info, AlertTriangle, X } from 'lucide-react';
import { Alert } from '../../design-system';
import { useAppStore } from '../../store/useAppStore';

export const ToastContainer: React.FC = () => {
  const toasts = useAppStore((s) => s.toasts);
  const dismissToast = useAppStore((s) => s.dismissToast);

  if (toasts.length === 0) return null;

  return (
    <div className="fixed bottom-9 right-4 z-50 flex flex-col gap-2 w-80 pointer-events-none">
      {toasts.map((toast) => {
        const Icon = {success: CheckCircle2, error: AlertCircle, warning: AlertTriangle, info: Info}[toast.level];
        return (
          <Alert key={toast.id} tone={toast.level === 'error' ? 'danger' : toast.level}
            className="pointer-events-auto shadow-[var(--cb-shadow)]">
            <Icon aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <div className="text-xs font-semibold text-[var(--cb-text)]">{toast.title}</div>
              {toast.detail && (
                <div className="mt-0.5 text-[11px] text-[var(--cb-secondary)] break-words line-clamp-3">
                  {toast.detail}
                </div>
              )}
            </div>
            <button
              aria-label="关闭提示" onClick={() => dismissToast(toast.id)}
              className="text-[var(--cb-muted)] hover:text-[var(--cb-text)] p-0.5 rounded"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </Alert>
        );
      })}
    </div>
  );
};

import React, { useId, useLayoutEffect, useRef } from 'react';
import { X } from 'lucide-react';
import { Button } from './controls';

export interface DialogProps {
  open: boolean;
  title: React.ReactNode;
  description?: React.ReactNode;
  icon?: React.ReactNode;
  children: React.ReactNode;
  width?: number;
  onClose: () => void;
  initialFocusRef?: React.RefObject<HTMLElement | null>;
}

/** A controlled native modal keeps the rest of the workspace inert. */
export function Dialog({ open, title, description, icon, children, width = 520, onClose, initialFocusRef }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  useLayoutEffect(() => {
    const node = ref.current;
    if (!open || !node) return;
    const trigger = document.activeElement;
    node.showModal();
    initialFocusRef?.current?.focus({ preventScroll: true });
    return () => {
      node.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, [open, initialFocusRef]);

  if (!open) return null;
  return (
    <dialog ref={ref} className="cbui-dialog" style={{ width }} aria-labelledby={titleId}
      aria-describedby={description ? descriptionId : undefined}
      onKeyDown={event => event.stopPropagation()}
      onCancel={event => { event.preventDefault(); onClose(); }}>
      <header className="cbui-dialog-header">
        {icon}
        <div>
          <h2 id={titleId} className="cbui-title">{title}</h2>
          {description && <p id={descriptionId}>{description}</p>}
        </div>
        <Button variant="ghost" size="sm" aria-label="关闭" onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </Button>
      </header>
      {children}
    </dialog>
  );
}

export function DialogBody({ children }: React.PropsWithChildren) {
  return <div className="cbui-dialog-body">{children}</div>;
}

export function DialogFooter({ children }: React.PropsWithChildren) {
  return <footer className="cbui-dialog-footer">{children}</footer>;
}

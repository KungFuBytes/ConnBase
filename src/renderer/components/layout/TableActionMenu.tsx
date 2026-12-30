import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

export interface MenuAnchor {
  trigger: HTMLElement;
  x: number;
  y: number;
}
export interface TableAction {
  label: string;
  icon: ReactNode;
  shortcut?: string;
  blocked?: string;
  run: () => void;
}

export function TableActionMenu({anchor, actions, caption, table, dismiss}: {
  anchor: MenuAnchor; actions: TableAction[]; caption?: string; table?: string; dismiss: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  function close() {
    dismiss();
    anchor.trigger.focus({preventScroll:true});
  }
  useLayoutEffect(() => {
    const menu = ref.current!;
    const fit = (n:number, limit:number) => Math.max(6,Math.min(n,limit-6));
    menu.style.left = fit(anchor.x,innerWidth-menu.offsetWidth)+'px';
    menu.style.top = fit(anchor.y,innerHeight-menu.offsetHeight)+'px';
    (menu.querySelector<HTMLButtonElement>('button:enabled') ?? menu).focus({preventScroll:true});
    const outside = (e: Event) => {
      if (!menu.contains(e.target as Node)) dismiss();
    };
    document.addEventListener('pointerdown',outside,true);
    document.addEventListener('scroll',outside,true);
    window.addEventListener('resize',dismiss);
    window.addEventListener('blur',dismiss);
    return () => {
      document.removeEventListener('pointerdown',outside,true);
      document.removeEventListener('scroll',outside,true);
      window.removeEventListener('resize',dismiss);
      window.removeEventListener('blur',dismiss);
    };
  },[anchor,dismiss]);

  return createPortal(<div ref={ref} role="menu" tabIndex={-1} aria-label="对象操作"
    className="fixed z-[100] w-56 max-w-[calc(100vw-12px)] max-h-[calc(100vh-12px)] overflow-auto rounded-md border border-[var(--cb-border)] bg-[var(--cb-panel)] p-1 text-xs text-[var(--cb-text)] shadow-lg"
    onContextMenu={e=>e.preventDefault()} onKeyDown={e => {
      e.stopPropagation();
      if (e.key==='Escape' || e.key==='Tab') { e.preventDefault(); close(); return; }
      if (!['ArrowDown','ArrowUp','Home','End'].includes(e.key)) return;
      e.preventDefault();
      const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'));
      const i = buttons.findIndex(el=>el===document.activeElement);
      const next = e.key==='Home' ? 0 : e.key==='End' ? buttons.length-1 :
        (i+(e.key==='ArrowUp' ? -1 : 1)+buttons.length)%buttons.length;
      buttons[next]?.focus();
    }}>
    {table && <div className="mx-2 mb-1 border-b border-[var(--cb-border)] py-1.5" title={caption+' / '+table}>
      <p className="break-all line-clamp-2 font-medium">来源 · {table}</p>
      <p className="truncate text-[11px] text-[var(--cb-secondary)]">{caption}</p>
    </div>}
    {actions.map(({label,icon,blocked,shortcut,run})=><button key={label} type="button" role="menuitem"
      aria-label={label} disabled={!!blocked} title={blocked} onClick={()=>{close();run();}}
      className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left enabled:hover:bg-[var(--cb-hover)] focus-visible:bg-[var(--cb-active)] disabled:text-[var(--cb-muted)]">
      {icon}<span className="min-w-0 flex-1 break-all">{label}
        {blocked && <span className="block text-[11px]">{blocked}</span>}
      </span>
      {shortcut && !blocked && <kbd aria-hidden className="text-[11px] text-[var(--cb-muted)]">{shortcut}</kbd>}
    </button>)}
  </div>,document.body);
}

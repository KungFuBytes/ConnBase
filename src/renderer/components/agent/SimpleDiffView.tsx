import React, { useMemo } from 'react';

interface DiffLine {
  kind: 'same' | 'add' | 'del';
  text: string;
}

function computeSimpleDiff(oldText: string, newText: string): DiffLine[] {
  const a = oldText.split(/\r?\n/);
  const b = newText.split(/\r?\n/);
  const out: DiffLine[] = [];
  const maxLen = Math.max(a.length, b.length);

  // Clean LCS-lite line comparison for config files
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push({ kind: 'same', text: a[i] });
      i++;
      j++;
    } else if (j < b.length && (i >= a.length || a.slice(i, i + 4).indexOf(b[j]) === -1)) {
      if (i < a.length && b.slice(j, j + 4).indexOf(a[i]) === -1) {
        out.push({ kind: 'del', text: a[i] });
        out.push({ kind: 'add', text: b[j] });
        i++;
        j++;
      } else {
        out.push({ kind: 'add', text: b[j] });
        j++;
      }
    } else if (i < a.length) {
      out.push({ kind: 'del', text: a[i] });
      i++;
    }
    if (out.length > maxLen * 2 + 20) break;
  }
  return out;
}

export const SimpleDiffView: React.FC<{ oldContent: string; newContent: string }> = ({
  oldContent,
  newContent,
}) => {
  const lines = useMemo(() => computeSimpleDiff(oldContent, newContent), [oldContent, newContent]);

  return (
    <div className="max-h-52 overflow-auto rounded border border-[var(--cb-border)] bg-[#090C12] font-mono-code text-[11px] leading-relaxed">
      {lines.map((line, idx) => (
        <div
          key={idx}
          className={`px-2 py-0.2 whitespace-pre-wrap break-all ${
            line.kind === 'add'
              ? 'bg-emerald-500/18 text-emerald-300'
              : line.kind === 'del'
                ? 'bg-rose-500/18 text-rose-300 line-through'
                : 'text-slate-400'
          }`}
        >
          <span className="inline-block w-4 select-none opacity-70">
            {line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '}
          </span>
          {line.text || ' '}
        </div>
      ))}
    </div>
  );
};

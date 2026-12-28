import { Tag } from 'lucide-react';

export function ConnectionTags({ tags }: { tags?: string[] }) {
  if (!tags?.length) return null;
  const label = tags.join('、');
  return (
    <span className="flex min-w-0 items-center gap-1 text-[length:var(--cb-font-sm)] text-[var(--cb-secondary)]" title={label}>
      <Tag size={11} className="shrink-0" aria-hidden="true" />
      <span className="truncate">{label}</span>
    </span>
  );
}

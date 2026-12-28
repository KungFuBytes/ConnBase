import type { ConnectionGroup } from '../types/connection';

export const DEFAULT_GROUPS: readonly ConnectionGroup[] = [
  { id: 'grp-local', name: '本地开发', color: '#38BDF8', order: 0 },
  { id: 'grp-staging', name: '测试环境', color: '#FBBF24', order: 1 },
  { id: 'grp-prod', name: '生产环境', color: '#FB7185', order: 2 },
];

/** Names are compared independently of case. The first spelling is kept for display. */
export function labelKey(value: string): string {
  return value.trim().toLowerCase();
}

export function isLabelName(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !/[\p{Cc}\u2028\u2029]/u.test(value);
}

export function normalizeTagNames(values: readonly string[], known: readonly string[] = []): string[] {
  if (!Array.isArray(values)) throw new Error('连接标签格式无效。');
  const names = new Map(known.map(name => [labelKey(name), name]));
  const selected = new Map<string, string>();
  for (const value of values) {
    if (!isLabelName(value)) throw new Error('标签名称不能为空或包含控制字符。');
    const key = labelKey(value);
    if (!selected.has(key)) selected.set(key, names.get(key) ?? value.trim());
  }
  return [...selected.values()];
}

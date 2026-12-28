import { ENV_META, type ConnectionConfig, type ConnectionGroup } from '../../../shared/types/connection';

export function searchable(text: string) {
  return text.normalize('NFKC').toLowerCase().trim();
}

/** Index once per list so filters and captions use the same visible group name. */
export function groupTitleFor(groups: ConnectionGroup[]) {
  const names = new Map(groups.map(group => [group.id, group.name]));
  return (c: ConnectionConfig) => c.groupId ? names.get(c.groupId) : undefined;
}

export function filterConnections(connections: ConnectionConfig[], groups: ConnectionGroup[], filter: string) {
  const groupTitle = groupTitleFor(groups);
  const query = searchable(filter);
  if (!query) return { groupTitle, query, matches: connections, labelMatch: false };
  const terms = query.split(/\s+/);
  let labelMatch = false;
  const matches = connections.filter(c => {
    const labels = searchable([groupTitle(c) ?? '未分组', ...(c.tags ?? [])].join(' '));
    const fields = searchable([c.name, c.host, c.type, c.database, c.env, ENV_META[c.env].label].join(' '));
    if (!terms.every(term => fields.includes(term) || labels.includes(term))) return false;
    if (terms.some(term => labels.includes(term))) labelMatch = true;
    return true;
  });
  return { groupTitle, query, matches, labelMatch };
}

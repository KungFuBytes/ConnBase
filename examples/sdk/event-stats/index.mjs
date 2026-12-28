export function run({ text, events }) {
  const counts = new Map()
  for (const event of events) {
    if (!event.operation || !event.table || (text.trim() && text.trim() !== event.table)) continue
    const name = (event.database || '?') + '.' + event.table
    if (!counts.has(name)) counts.set(name, { INSERT: 0, UPDATE: 0, DELETE: 0 })
    counts.get(name)[event.operation]++
  }
  return {
    type: 'table',
    columns: ['表', '新增事件', '更新事件', '删除事件'],
    rows: [...counts].map(([name, row]) => [name, row.INSERT, row.UPDATE, row.DELETE])
  }
}

import type { DDLChangeRequest } from '../../shared/types/database';
import type { ConnectionRegistry } from '../drivers/registry';

type Registry = Pick<ConnectionRegistry, 'getSession' | 'getSqlAdapter'>;

/** Validate the entire change set. A partial preview is unsafe even when other clauses are valid. */
export async function prepareDdl(registry: Registry, req: DDLChangeRequest) {
  const adapter = registry.getSqlAdapter(req.connectionId);
  const type = registry.getSession(req.connectionId).config.type;
  if (!req.table.trim()) throw Error('请先填写表名。');
  const active = req.columns.filter(c => c.status !== 'deleted');
  if ((req.isNewTable && !active.length) || active.some(c => !c.name.trim() || !c.type.trim())) {
    throw Error('每列都需要有效的名称和类型。');
  }
  const names = new Set(active.map(c => c.name));
  if (names.size !== active.length) throw Error('列名重复。');
  for (const index of req.indexes ?? []) {
    if (index.status === 'added' && (!index.name.trim() || !index.columns.length ||
        index.columns.some(k => !names.has(k)))) throw Error('请填写索引名称，并选择有效的列。');
  }
  if (!req.isNewTable && type === 'sqlite' && req.columns.some(c => c.status === 'modified')) {
    const {columns} = await adapter.getTableStructure(req.database, req.table, req.schema);
    if (adapter !== registry.getSqlAdapter(req.connectionId)) throw Error('连接已更换，请重新加载表结构。');
    for (const c of req.columns.filter(c => c.status === 'modified')) {
      const old = columns.find(x => x.name === (c.originalName || c.name));
      if (!old || old.name === c.name || old.type !== c.type || old.primaryKey !== c.primaryKey ||
          old.defaultValue !== c.defaultValue || old.nullable !== c.nullable ||
          !!old.autoIncrement !== !!c.autoIncrement || (old.comment ?? '') !== (c.comment ?? '')) {
        throw Error('SQLite 修改现有列只支持重命名。其他定义变更需要重建表，尚未执行任何操作。');
      }
    }
  }
  const statements = adapter.previewDDL(req);
  if (!statements.length || statements.some(s => !s.trim())) throw Error('没有可执行的结构变更，请检查设计内容。');
  return {adapter, statements};
}

export async function applyVerifiedDdl(registry: Registry, req: DDLChangeRequest) {
  if (registry.getSession(req.connectionId).config.readOnly) throw Error('只读连接不允许修改表结构。');
  const { adapter } = await prepareDdl(registry, req);
  if (adapter !== registry.getSqlAdapter(req.connectionId)) throw Error('连接已更换，请重新预览。');
  const result = await adapter.applyDDL(req);
  if (!result.success) return result;
  if (!result.statements.length) throw Error('连接器未返回实际执行的语句，请核实表结构。');
  // Never retry a DDL automatically. Several servers implicitly commit before ALTER.
  try {
    const structure = await adapter.getTableStructure(req.database,req.table,req.schema);
    const columns = new Map(structure.columns.map(c=>[c.name,c]));
    const expected = new Set(req.columns.filter(c=>c.status!=='deleted').map(c=>c.name));
    const sqlite = registry.getSession(req.connectionId).config.type==='sqlite';
    for (const col of req.columns) {
      const old = col.originalName || col.name;
      if ((col.status==='deleted' || col.status==='modified') && !expected.has(old) && columns.has(old)) {
        throw Error('原列仍存在');
      }
      if (col.status==='deleted') continue;
      const now = columns.get(col.name);
      if (!now) throw Error('缺少列');
      if (sqlite && (col.status==='modified' || col.status==='added') &&
          (now.type.trim().toUpperCase() !== col.type.trim().toUpperCase() || !!now.primaryKey !== !!col.primaryKey)) {
        throw Error('列定义不一致');
      }
    }
    for (const idx of req.indexes ?? []) {
      const found = structure.indexes.find(i=>i.name===idx.name);
      if ((idx.status==='added' && (!found || found.unique!==idx.unique)) ||
          (idx.status==='deleted' && found && !req.indexes?.some(i=>i.name===idx.name && i.status==='added'))) {
        throw Error('索引定义不一致');
      }
    }
    if (adapter !== registry.getSqlAdapter(req.connectionId)) throw Error('连接已更换');
    return result;
  } catch {
    return {success:false,statements:result.statements,error:'已发送 DDL，回读未能确认预期结构。请刷新并核对实际结果，勿重复提交。'};
  }
}

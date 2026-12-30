import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyGridMutations, getGridData, protectGridDrafts } from '../plugins/workbenches/data/src/main/ipc/tableGrid';
import type { ConnectionRegistry } from '../src/main/drivers/registry';
import type { ApplyMutationsRequest, ColumnMeta, TableDataResponse } from '../src/shared/types/database';
import {
  applyCellEdit, editDraft, emptyDraftHistory, emptyGridDraft, gridChanges, redoDraft, revertChange, undoDraft,
} from '../plugins/workbenches/data/src/renderer/components/workbench/gridDraft';
import { buildGridFilter } from '../plugins/workbenches/data/src/shared/utils/gridFilters';
import { useAppStore } from '../src/renderer/store/useAppStore';
import { EventEmitter } from 'node:events';
import type { BrowserWindow } from 'electron';

const col = (name: string, primaryKey = false): ColumnMeta => ({
  name, primaryKey, type: 'TEXT', nullable: !primaryKey, defaultValue: null,
});
const req = { connectionId: 'test', database: 'main', table: 'orders', page: 1, pageSize: 50 };
const columns = [col('tenant', true), col('id', true), col('name'), col('note')];
const primaryKeys = { tenant: 'a', id: 0 };
const row = { ...primaryKeys, name: 'before', note: null };
const data: TableDataResponse = {
  columns, rows: [row], totalRows: 1, page: 1, pageSize: 50, durationMs: 0, executedSql: '',
};
const update = { type: 'update' as const, primaryKeys, changes: { name: 'after' }, originalValues: { name: 'before' } };
const deletion = { type: 'delete' as const, primaryKeys, originalValues: { name: 'before', note: null } };

function fixture(page = data, safe = true, readOnly = false) {
  const applyMutations = vi.fn(async () => ({ success: true, executedStatements: [], affectedRows: 1 }));
  const adapter = {
    capabilities: { 'sql.safe-mutations': safe }, applyMutations,
    getTableData: async () => page,
    getTableStructure: vi.fn(async () => ({ columns: page.columns })),
  };
  const registry = {
    getSession: () => ({ adapter, config: { readOnly, type: 'sqlite' } }),
    getSqlAdapter: vi.fn(() => adapter),
  } as unknown as ConnectionRegistry;
  const send = (...mutations: unknown[]) =>
    applyGridMutations(registry, { ...req, mutations } as ApplyMutationsRequest);
  return { adapter, registry, send, applyMutations };
}

describe('table grid IPC', () => {
  it('uses complete composite keys and fresh metadata, including key value zero and nullable originals', async () => {
    const { registry, send, adapter } = fixture();
    expect((await getGridData(registry, req)).mutationReadOnlyReason).toBeUndefined();
    await send(update);
    await send(deletion);
    expect(adapter.getTableStructure).toHaveBeenCalledTimes(2);
    expect(adapter.applyMutations).toHaveBeenCalledWith({ ...req, mutations: [deletion] });
  });

  it('rejects a duplicate table without a key and a driver without transactional checks', async () => {
    for (const f of [
      fixture({ ...data, columns: [col('name')], rows: [row, row] }), fixture(data, false), fixture(data, true, true),
    ]) {
      expect((await getGridData(f.registry, req)).mutationReadOnlyReason).toBeTruthy();
      await expect(f.send(update)).rejects.toThrow();
      await expect(f.send({ type: 'insert', values: { name: 'x' } })).rejects.toThrow();
      expect(f.applyMutations).not.toHaveBeenCalled();
    }
  });

  it('rejects missing, null, non-scalar, non-finite or lossy identities before dispatch', async () => {
    for (const id of [null, undefined, '', '  ', {}, [], NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      const f = fixture({ ...data, rows: [{ ...row, id }] });
      expect((await getGridData(f.registry, req)).mutationReadOnlyReason).toMatch(/主键/);
      await expect(f.send({ ...update, primaryKeys: { ...primaryKeys, id } })).rejects.toThrow(/主键/);
      expect(f.applyMutations).not.toHaveBeenCalled();
    }
  });

  it('rejects duplicate identities in a page or batch, independent of key order', async () => {
    const f = fixture({ ...data, rows: [row, row] });
    expect((await getGridData(f.registry, req)).mutationReadOnlyReason).toMatch(/重复/);
    await expect(f.send(update, { ...deletion, primaryKeys: { id: 0, tenant: 'a' } })).rejects.toThrow(/重复/);
    expect(f.applyMutations).not.toHaveBeenCalled();
  });

  it('rejects old input, incomplete keys, key edits, unknown columns and omitted originals', async () => {
    const f = fixture();
    for (const bad of [
      null, { type: 'upsert' }, { type: 'delete', primaryKeys }, { type: 'update', primaryKeys, changes: { name: 'new' } },
      { ...update, primaryKeys: {} }, { ...update, primaryKeys: { tenant: 'a' } },
      { ...update, primaryKeys: { ...primaryKeys, name: 'before' } }, { ...update, primaryKeys: [0] },
      { ...update, changes: { id: 9 }, originalValues: { id: 0 } },
      { ...update, changes: { x: 'z' }, originalValues: { x: 'y' } },
      { ...update, changes: {} }, { ...update, originalValues: { name: undefined } },
      { ...update, originalValues: { name: 'before', note: null } },
      { ...deletion, originalValues: { name: 'before' } },
      { type: 'insert', values: { unknown: 1 } },
    ]) {
      await expect(f.send(bad)).rejects.toThrow();
    }
    expect(f.applyMutations).not.toHaveBeenCalled();
  });

  it('stops if the session changed while metadata was loading', async () => {
    const f = fixture();
    vi.mocked(f.registry.getSqlAdapter).mockReturnValueOnce({ ...f.adapter } as unknown as ReturnType<ConnectionRegistry['getSqlAdapter']>);
    await expect(f.send(update)).rejects.toThrow(/连接已更换/);
    expect(f.applyMutations).not.toHaveBeenCalled();
  });

  it('validates WHERE even on a writable connection', async () => {
    const { registry } = fixture();
    await expect(getGridData(registry, { ...req, whereClause: "id=1; DELETE FROM orders" })).rejects.toThrow(/筛选/);
    await expect(getGridData(registry, { ...req, whereClause: "id IN (SELECT nextval('s'))" })).rejects.toThrow(/只读/);
    expect((await getGridData(registry, { ...req, whereClause: "id=1 AND note IS NULL" })).rows).toEqual([row]);
  });

  it('rejects invalid paging and sort arguments before calling the adapter', async () => {
    const { registry } = fixture();
    for (const invalid of [
      { page: 0 }, { pageSize: -1 }, { pageSize: 1.2 }, { pageSize: '100' }, { page: Number.MAX_SAFE_INTEGER },
      { sortDirection: 'custom' }, { sortColumn: {} },
    ]) {
      await expect(getGridData(registry, { ...req, ...invalid } as typeof req)).rejects.toThrow(/分页或排序/);
    }
    expect(registry.getSqlAdapter).not.toHaveBeenCalled();
  });
});

describe('column filters', () => {
  it('quotes identifiers, apostrophes and literal values without coercing identifiers or allowing expressions', () => {
    const sql = buildGridFilter({ join: 'AND', rules: [
      { column: 'name', operator: '=', value: "O'Brien' OR 1=1" },
      { column: 'id', operator: '<>', value: '00123' },
      { column: 'note', operator: 'IS NULL', value: '' },
    ] }, columns, 'sqlite');
    expect(sql).toBe(`"name" = 'O''Brien'' OR 1=1' AND "id" <> '00123' AND "note" IS NULL`);
    expect(buildGridFilter({ join: 'OR', rules: [
      { column: 'name', operator: 'LIKE', value: '王%' },
      { column: 'id', operator: '>=', value: '9' },
    ] }, columns, 'mysql')).toBe("\u0060name\u0060 LIKE '王%' OR \u0060id\u0060 >= '9'");
  });

  it('rejects forged fields, operators, condition joins and ambiguous literals', () => {
    const rule = {column: 'name', operator: '=' as const, value: 'x'};
    for (const invalid of [
      {column: 'wrong'}, {operator: '=1 OR ' as '='}, {value: "x'; DELETE FROM orders"},
      {value: "x\\' OR 1=1"}, {value: '/*comment*/'},
    ]) {
      expect(() => buildGridFilter({ join: 'AND', rules: [{ ...rule, ...invalid }] }, columns, 'mysql')).toThrow();
    }
    expect(() => buildGridFilter({ join: 'UNION' as 'AND', rules: [rule] }, columns, 'sqlite')).toThrow();
  });
});

describe('table draft', () => {
  const editor = { isNew: false, rowIdx: 0, colName: 'name', draft: 'after', initialText: 'before' };
  it('sends original values, prioritises deletion and drops edits restored to their original value', () => {
    const draft = applyCellEdit(data, emptyGridDraft(), editor);
    expect(gridChanges(data, draft)).toEqual([{ rowIdx: 0, mutation: update }]);
    expect(gridChanges(data, { ...draft, deletedRowIdxs: new Set([0]) })).toEqual([{ rowIdx: 0, mutation: deletion }]);
    const undone = applyCellEdit(data, draft, { ...editor, draft: 'before', initialText: 'after' });
    expect(gridChanges(data, undone)).toEqual([]);
    expect(gridChanges({ ...data, columns: [col('name')] }, draft)).toEqual([]);
    expect(gridChanges(data, applyCellEdit(data, emptyGridDraft(), { ...editor, colName: 'id' }))).toEqual([]);
  });

  it('tracks undo and redo for edits, deletes, inserts and individual reverts without changing old snapshots', () => {
    const edited = editDraft(emptyDraftHistory(), d => applyCellEdit(data, d, editor));
    const deleted = editDraft(edited, d => ({ ...d, deletedRowIdxs: new Set([0]) }));
    const inserted = editDraft(deleted, d => ({ ...d, newRows: [row] }));
    expect(undoDraft(inserted).current).toEqual(deleted.current);
    expect(undoDraft(undoDraft(inserted)).current).toEqual(edited.current);
    expect(redoDraft(undoDraft(inserted)).current).toEqual(inserted.current);
    const [del, add] = gridChanges(data, inserted.current);
    const restored = revertChange(inserted.current, del);
    expect(gridChanges(data, restored)[0].mutation).toEqual(update);
    const noInsert = revertChange(restored, add);
    expect(noInsert).toEqual(edited.current);
    expect(gridChanges(data, inserted.current)[0].mutation).toEqual(deletion);
    const branch = editDraft(undoDraft(inserted), d => revertChange(d, del));
    expect(branch.future).toHaveLength(0);
    const partial = applyCellEdit(data, branch.current, { ...editor, colName: 'note', initialText: '', draft: 'x' });
    const change = gridChanges(data, partial)[0];
    expect(gridChanges(data, revertChange(partial, change, 'note'))[0].mutation).toEqual(update);
    expect(gridChanges(data, revertChange(partial, change))).toEqual([]);
  });

  it('keeps an empty string, literal NULL and large numbers distinct from SQL NULL', () => {
    for (const text of ['', 'NULL', '00017', '9223372036854775807', '1234567890.0091001']) {
      const draft = applyCellEdit(data, emptyGridDraft(), { ...editor, draft: text });
      expect(draft.editedCells[0].name).toBe(text);
    }
    expect(applyCellEdit(data, emptyGridDraft(), editor, true).editedCells[0].name).toBeNull();
    const nullable = { ...editor, colName: 'note', draft: '', initialText: null };
    const empty = emptyGridDraft();
    expect(applyCellEdit(data, empty, nullable)).toBe(empty);
    const cleared = applyCellEdit(data, empty, { ...nullable, touched: true });
    expect(gridChanges(data, cleared)[0].mutation).toMatchObject({ originalValues: { note: null }, changes: { note: '' } });
  });

  afterEach(() => useAppStore.setState(useAppStore.getInitialState(), true));
  it('blocks tab removal, disconnect and connection deletion before any IPC call', async () => {
    const state = useAppStore.getState();
    const id = state.openTab({ kind: 'sql-table', title: 'orders', connectionId: 'test', dbType: 'sqlite', dirty: true });
    state.closeTab(id);
    expect(useAppStore.getState().gridCloseRequest).toEqual({ id, target: 'tab' });
    state.cancelGridClose();
    state.closeOtherTabs('different');
    await state.disconnect('test');
    await state.deleteConnection('test');
    expect(useAppStore.getState().tabs).toHaveLength(1);
    state.updateTab(id, { dirty: false });
    state.closeTab(id);
    expect(useAppStore.getState().tabs).toHaveLength(0);
  });

  it('guards native close, ignores subframes and resets for the locked document', () => {
    const contents = Object.assign(new EventEmitter(), { mainFrame: {}, ipc: new EventEmitter(), send: vi.fn() });
    const window = Object.assign(new EventEmitter(), { webContents: contents });
    protectGridDrafts(window as unknown as BrowserWindow);
    const preventDefault = vi.fn();
    contents.ipc.emit('window:gridDrafts', { senderFrame: {} }, true);
    window.emit('close', { preventDefault });
    expect(preventDefault).not.toHaveBeenCalled();
    contents.ipc.emit('window:gridDrafts', { senderFrame: contents.mainFrame }, true);
    window.emit('close', { preventDefault });
    expect(contents.send).toHaveBeenCalledWith('window:reviewGridDrafts', 'window');
    contents.emit('before-input-event', { preventDefault }, { type: 'keyDown', key: 'r', control: true });
    expect(contents.send).toHaveBeenCalledWith('window:reviewGridDrafts', 'reload');
    contents.emit('did-navigate');
    window.emit('close', { preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(2);
  });
});

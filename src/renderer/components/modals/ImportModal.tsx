import React, { useState } from 'react';
import { Upload } from 'lucide-react';
import type { DbType } from '../../../shared/types/connection';
import type { ImportFormat, ImportMapping, ImportMode, ImportPreview, ImportRequest, ImportReview, ImportSelection } from '../../../shared/types/workspace';
import { formatError } from '../../../shared/utils/formatters';
import { checkMapping, checkUpdateFields, convertImportValue, importConversions, mapImportRow } from '../../../shared/utils/importMapping';
import { isSqlDb } from '../../../shared/utils/sqlUtils';
import { Alert, Button, Dialog, DialogBody, DialogFooter, Field, Select } from '../../design-system';
import { getApi } from '../../services/api';
import { useAppStore } from '../../store/useAppStore';
import { ImportReviewPanel } from './ImportReviewPanel';

interface ImportModalProps {
  open: boolean;
  readOnly?: boolean;
  connectionId: string;
  dbType: DbType;
  database: string;
  schema?: string;
  tableOrCollection: string;
  onImported: () => void;
  onClose: () => void;
}

function showValue(value: unknown, missing: string) {
  if (value === undefined) return missing;
  if (value === null) return 'NULL';
  return JSON.stringify(value);
}

function proposedValue(value: unknown, field: ImportMapping, mode: ImportMode) {
  if (field.target === null) return '跳过';
  if (!field.target) return '待选择';
  if (mode === 'update' && (value == null || (typeof value === 'string' && !value.trim()))
    && !(value === '' && field.conversion === 'empty-null')) return '保留数据库原值';
  try {
    return showValue(convertImportValue(value, field.conversion), '省略字段');
  } catch {
    return '无法转换';
  }
}

function validate(preview: ImportPreview | undefined, mapping: ImportMapping[], mode: ImportMode) {
  if (!preview || preview.script !== undefined || !preview.total) return '';
  try {
    checkMapping(mapping, preview.mapping.map(m => m.source), preview.columns);
    if (mode === 'update') checkUpdateFields(mapping, preview.columns ?? []);
    else for (const row of preview.sample) mapImportRow(row, mapping, preview.columns);
    return '';
  } catch (err) {
    return formatError(err);
  }
}

export const ImportModal = (props: ImportModalProps) => props.open ? <ImportDialog {...props} /> : null;

function ImportDialog({ connectionId, dbType, database, schema, tableOrCollection, onImported, onClose, readOnly }: ImportModalProps) {
  const pushToast = useAppStore(s => s.pushToast);
  const [format, setFormat] = useState<ImportFormat>(isSqlDb(dbType) ? 'csv' : 'json');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<ImportPreview>();
  const [filePath, setFilePath] = useState('');
  const [mapping, setMapping] = useState<ImportMapping[]>([]);
  const [mode, setMode] = useState<ImportMode>(readOnly ? 'update' : 'append');
  const [review, setReview] = useState<ImportReview>();
  const [index, setIndex] = useState(0);
  const issue = validate(preview, mapping, mode);
  const sample = preview?.sample[index];

  function changeField(i: number, patch: Partial<ImportMapping>) {
    setMapping(fields => fields.map((field, j) => i === j ? { ...field, ...patch } : field));
    setError('');
  }

  async function submit(action: ImportRequest['action'], selection?: ImportSelection[]) {
    if (busy || (action !== 'preview' && (!preview?.total || issue))) return;
    setBusy(true);
    setError('');
    try {
      const base = { connectionId, dbType, database, schema, tableOrCollection, format };
      const request: ImportRequest = action === 'preview'
        ? { ...base, action, mode }
        : action === 'apply' || action === 'compare'
          ? { ...base, action, token: preview!.token, mapping }
          : { ...base, action, token: review!.token, selection: selection! };
      const res = await getApi().io.importData(request);
      if (res.canceled) return;
      if (res.canRemap) {
        setError(res.error || '请修改字段映射。');
        return;
      }
      if (!res.success) throw new Error(res.error || '导入失败，请重试。');
      if (action === 'preview') {
        if (!res.preview) throw new Error('未收到文件预览。');
        setPreview(res.preview);
        setMapping(res.preview.mapping);
        setIndex(0);
        setFilePath(res.filePath ?? '');
        return;
      }
      if (res.review) {
        setReview(res.review);
        return;
      }
      if (res.importedCount === undefined) throw new Error('未收到执行结果，请重新核对。');
      pushToast({
        level: 'success',
        title: format === 'sql' ? `脚本已执行 · 影响 ${res.importedCount} 行`
          : mode === 'update' ? `已更新 ${res.importedCount} 条记录` : `已导入 ${res.importedCount} 条记录`,
        detail: res.filePath,
      });
      onImported();
      onClose();
    } catch (err) {
      setError(formatError(err));
      if (action === 'apply') setPreview(undefined);
    } finally {
      setBusy(false);
    }
  }

  async function exportReview(selection: ImportSelection[]) {
    if (busy || !review) return;
    setBusy(true);
    setError('');
    try {
      const res = await getApi().io.exportData({
        scope: 'review', format: 'xlsx', connectionId, token: review.token, selection,
        tableOrCollection: tableOrCollection + '-差异报告',
      },crypto.randomUUID());
      if (res.canceled) return;
      if (!res.success) throw new Error(res.error || '导出差异报告失败。');
      pushToast({ level: 'success', title: '已导出差异报告', detail: res.filePath });
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBusy(false);
    }
  }

  if (review) return (
    <Dialog open title={`核对已有记录 · ${tableOrCollection}`} description={filePath} width={860}
      onClose={() => { if (!busy) onClose(); }}>
      <ImportReviewPanel review={review} busy={busy} error={error} onClose={onClose} onSubmit={submit} onExport={exportReview} />
    </Dialog>
  );

  return (
    <Dialog open title={`导入数据 · ${tableOrCollection}`} description={[database, schema].filter(Boolean).join(' / ')}
      width={preview ? 810 : 520} icon={<Upload size={16} />} onClose={() => { if (!busy) onClose(); }}>
      <DialogBody>
        <div className="cbui-stack text-[13px]">
          {!preview ? (<>
            <Field label="源文件格式" hint={format === 'csv' ? 'UTF-8，逗号分隔。首行为列名，所有字段默认按文本读取。'
              : format === 'xlsx' ? '单张工作表，首行为列名，最多 10,000 条。公式请粘贴为值，编号请存为文本。'
              : format === 'json' ? 'UTF-8，单个对象或对象数组。长编号和高精度金额请用双引号。' : '仅执行可信来源的 SQL 文件。'}>
              <Select value={format} disabled={busy} onChange={e => {
                setFormat(e.target.value as ImportFormat);
                if (e.target.value === 'xlsx') setMode('update');
                if (e.target.value === 'sql') setMode('append');
                setError('');
              }}>
                <option value="csv">CSV</option>
                <option value="json">JSON</option>
                {isSqlDb(dbType) && <option value="xlsx">Excel (.xlsx)</option>}
                {isSqlDb(dbType) && !readOnly && <option value="sql">SQL</option>}
              </Select>
            </Field>
            {isSqlDb(dbType) && format !== 'sql' && (
              <Field label="导入方式" hint={mode === 'update' ? '按完整主键核对。默认保留空白字段的原值，不新增记录。' : undefined}>
                <Select disabled={busy || format === 'xlsx' || readOnly} value={mode} onChange={e => setMode(e.target.value as ImportMode)}>
                  {!readOnly && <option value="append">追加记录</option>}
                  <option value="update">{readOnly ? '只读核对已有记录' : '核对已有记录，仅更新'}</option>
                </Select>
              </Field>
            )}
            <p className="text-xs text-[var(--cb-secondary)]">
              {format === 'xlsx' ? '文件最多 8 MiB，解压后最多 32 MiB，最多 128 列。'
                : mode === 'update' ? '文件最多 32 MiB，一次最多核对 10,000 条。' : '文件最多 32 MiB。'}
            </p>
          </>) : (
            <>
              <div className="cbui-row">
                <span className="flex-1 min-w-0 truncate" title={filePath}>{filePath}</span>
                <span>{preview.total} {format === 'sql' ? '条语句' : '条记录'}</span>
                <Button size="sm" disabled={busy} onClick={() => { setPreview(undefined); setError(''); }}>重新选择</Button>
              </div>
              {!preview.total && <Alert>文件没有可导入的内容，请重新选择。</Alert>}
              {preview.script !== undefined && (
                <>
                  <Alert tone="warning">预览最多显示前 2,000 个字符。确认后会执行整个文件，可能改动其他表，部分语句无法回滚。</Alert>
                  <pre className="cbui-code">{preview.script}</pre>
                </>
              )}
              {sample && (
                <>
                  <div className="cbui-row">
                    <strong>字段映射</strong>
                    <div className="ml-auto">
                      <Select size="sm" aria-label="切换预览记录" value={index} disabled={busy} onChange={e => setIndex(Number(e.target.value))}>
                        {preview.sample.map((row, i) => (
                          <option key={row.position} value={i}>预览第 {row.position} {format === 'json' ? '项' : '行'}</option>
                        ))}
                      </Select>
                    </div>
                  </div>
                  <div className="overflow-auto max-h-[45vh]">
                    <table className="cbui-table min-w-[660px]">
                      <thead className="sticky top-0">
                        <tr><th>源字段</th><th>原值</th><th>目标字段</th><th>转换</th><th>拟写值</th></tr>
                      </thead>
                      <tbody>
                        {mapping.map((field, i) => {
                          const value = Object.hasOwn(sample.values, field.source) ? sample.values[field.source] : undefined;
                          const options = preview.columns ?? [{ name: field.source, type: '' }];
                          const target = field.target === null ? 'skip' : String(options.findIndex(c => c.name === field.target));
                          return (
                            <tr key={field.source}>
                              <td className="min-w-20 max-w-32">{field.source}</td>
                              <td className="min-w-24 max-w-44 font-mono whitespace-pre-wrap">{showValue(value, '缺失')}</td>
                              <td className="w-48 min-w-40">
                                <Select size="sm" aria-label={`${field.source} 的目标字段`} disabled={busy}
                                  value={target} onChange={e => changeField(i, { target: e.target.value === 'skip' ? null : options[Number(e.target.value)].name })}>
                                  <option value="-1" disabled>请选择</option>
                                  <option value="skip">跳过字段</option>
                                  {options.map((c, j) => <option key={c.name} value={j}>{c.name} {c.type}{mode === 'update' && 'primaryKey' in c && c.primaryKey ? ' · 主键' : ''}</option>)}
                                </Select>
                              </td>
                              <td className="w-40 min-w-36">
                                <Select size="sm" aria-label={`${field.source} 的转换方式`} disabled={busy || field.target === null}
                                  value={field.conversion} onChange={e => changeField(i, { conversion: e.target.value as ImportMapping['conversion'] })}>
                                  {Object.entries(importConversions).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
                                </Select>
                              </td>
                              <td className="min-w-24 max-w-44 font-mono whitespace-pre-wrap">{proposedValue(value, field, mode)}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                  <p className="text-xs text-[var(--cb-secondary)]">
                    预览前 {preview.sample.length} 条记录。{mode === 'update'
                      ? '下一步只读取匹配的记录。空白字段默认保留原值。'
                      : isSqlDb(dbType)
                      ? '省略的字段使用数据库默认值，目标列类型可能改变实际存储值。'
                      : '文档逐条写入。发生错误时已写入的文档会保留。'}
                  </p>
                </>
              )}
            </>
          )}
          {(issue || error) && <Alert tone="danger">{issue || error}</Alert>}
        </div>
      </DialogBody>
      <DialogFooter>
        <Button onClick={onClose} disabled={busy}>取消</Button>
        <Button variant="primary" busy={busy} disabled={!!preview && (!preview.total || !!issue)}
          onClick={() => submit(!preview ? 'preview' : mode === 'update' ? 'compare' : 'apply')}>
          {!preview ? '选择文件并预览' : mode === 'update' ? '核对差异' : format === 'sql' ? '执行整个脚本' : `确认导入 ${preview.total} 条`}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

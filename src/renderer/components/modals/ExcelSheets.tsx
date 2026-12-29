import { useLayoutEffect, useRef, useState } from 'react';
import type { ImportPreview, ImportReview, ImportSource, ImportWorkbook } from '../../../shared/types/workspace';
import { excelNameKey } from '../../../shared/utils/importMapping';
import { Alert, Button, DialogBody, DialogFooter } from '../../design-system';

const text = (value: unknown) => typeof value === 'string' && !!value.trim();
const validName = (name: string) => text(name) && !!excelNameKey(name) && name.length <= 31 && !/[\0-\x1f\ufffd]/.test(name);
const same = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);

export const excelLocation = ({ sheet, row }: ImportSource) => sheet + ' · 第 ' + row + ' 行';

export function validWorkbook(book: ImportWorkbook) {
  return text(book.token) && Array.isArray(book.sheets) && book.sheets.length > 1 && book.sheets.length <= 64 &&
    book.sheets.every(s => s && validName(s.name) && Number.isSafeInteger(s.rows) && s.rows >= 0 && s.rows <= 10000 &&
      Array.isArray(s.headers) && s.headers.length <= 128 && s.headers.every(text) &&
      new Set(s.headers.map(excelNameKey)).size === s.headers.length) &&
    new Set(book.sheets.map(s => excelNameKey(s.name))).size === book.sheets.length;
}

// A position is a selection ID for the entire batch. Each sheet restarts at row 2.
export function validExcelRows(preview: ImportPreview, book?: ImportWorkbook, review?: ImportReview, request?: string[]) {
  const { selectedSheets: names, total } = preview;
  if (!text(preview.token) || !Array.isArray(names) || !names.length || !names.every(validName) ||
      !Number.isSafeInteger(total) || total < 1 || total > 10000 || !Array.isArray(preview.mapping) ||
      (request && !same(request, names)) || (review && !text(review.token))) return false;
  const fields = preview.mapping.map(m => m?.source);
  if (!fields.length || fields.length > 128 || !fields.every(text) || new Set(fields.map(excelNameKey)).size !== fields.length) return false;
  const sheets = book ? book.sheets.filter(s => names.includes(s.name)) : [{ name: names[0], rows: total }];
  if (!same(sheets.map(s => s.name), names) || sheets.reduce((n, sheet) => n + sheet.rows, 0) !== total) return false;
  if (book && book.sheets.some(s => names.includes(s.name) && (!s.rows || !same(s.headers, fields)))) return false;
  const rows = review ? review.rows : preview.sample;
  if (!Array.isArray(rows) || rows.length !== (review ? total : Math.min(5, total))) return false;
  let index = 0;
  for (const sheet of sheets) {
    for (let i = 0; i < sheet.rows && index < rows.length; i++, index++) {
      const row = rows[index];
      if (row?.position !== index + 2 || row.source?.sheet !== sheet.name || row.source.row !== i + 2) return false;
    }
  }
  return true;
}

interface Props {
  book: ImportWorkbook;
  file: string;
  busy: boolean;
  cancel: () => void;
  reset: () => void;
  preview: (names: string[]) => void;
}

export function ExcelSheets({ book, file, busy, cancel, reset, preview }: Props) {
  const [checked, setChecked] = useState(new Set<string>());
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => { heading.current?.focus(); }, []);
  const selected = book.sheets.filter(s => checked.has(s.name));
  const total = selected.reduce((n, s) => n + s.rows, 0);
  const issue = selected.some(s => !same(s.headers, selected[0].headers)) ? '所选工作表的列名或顺序不同，请分开核对。'
    : total > 10000 ? '所选工作表合计不能超过 10,000 条，请减少选择。' : '';
  return <>
    <DialogBody>
      <div className="cbui-stack text-[13px]">
        <div className="cbui-row">
          <span className="flex-1 min-w-24 truncate" title={file}>{file}</span>
          <Button size="sm" disabled={busy} onClick={reset}>重新选择文件</Button>
        </div>
        <h3 tabIndex={-1} ref={heading} className="font-semibold">选择工作表</h3>
        <p>可合并核对列名和顺序相同的工作表。匹配键在所选表中重复时，相关记录都不更新。</p>
        <div className="max-h-[45vh] overflow-auto">
          <table className="cbui-table table-fixed break-all" aria-label="工作表">
            <thead className="sticky top-0"><tr><th className="w-2/5">工作表</th><th className="w-20">记录数</th><th>表头</th></tr></thead>
            <tbody>{book.sheets.map(({ name, rows, headers }) => (
              <tr key={name}>
                <td><label className="flex items-start gap-2">
                  <input type="checkbox" aria-label={'选择工作表 ' + name} checked={checked.has(name)}
                    disabled={busy || !headers.length || !rows}
                    onChange={event => {
                      const next = new Set(checked);
                      if (event.target.checked) next.add(name); else next.delete(name);
                      setChecked(next);
                    }} />
                  <span className="min-w-0">{name}</span>
                </label></td>
                <td>{rows.toLocaleString('zh-CN')}</td>
                <td><div className="max-h-24 overflow-auto">{!headers.length ? '空表或表头无效，无法选择'
                  : !rows ? '仅有表头，暂无数据' : headers.join('、')}</div></td>
              </tr>
            ))}</tbody>
          </table>
        </div>
        <p role="status">已选 {selected.length} / {book.sheets.length} 张工作表 · 共 {total.toLocaleString('zh-CN')} 条记录</p>
        {issue && <Alert tone="danger">{issue}</Alert>}
      </div>
    </DialogBody>
    <DialogFooter>
      <Button disabled={busy} onClick={cancel}>取消</Button>
      <Button variant="primary" busy={busy} disabled={!total || !!issue}
        onClick={() => preview(selected.map(s => s.name))}>预览所选工作表</Button>
    </DialogFooter>
  </>;
}

import type { ImportReview, ImportSelection } from '../../shared/types/workspace';
import { reviewLabels } from '../../shared/utils/importMapping';
import { textWorkbook } from './textWorkbook';

export function reviewWorkbook(review: ImportReview, selection: ImportSelection[]) {
  const selected = new Map(selection.map(item => [item.position, new Set(item.fields)]));
  const book = textWorkbook();
  const write = book.worksheet('差异报告', [12, 16, 38, 22, 32, 32, 14, 38]);
  const add = (values: unknown[]) => write(values.map(value =>
    value === null ? 'NULL' : value === undefined ? '' : value === '' ? '""' : String(value)));
  const title = review.match.kind === 'primary' ? '主键' : '业务键 · ' + review.match.index;
  add(['源行号', '状态', title, '差异字段', '数据库旧值', '文件拟写值', '勾选更新', '说明']);
  for (const row of review.rows) {
    const keys = Object.entries(row.matchValues).map(([key, v]) => key + '=' + (JSON.stringify(v) ?? '缺失')).join('、');
    const common = [row.position, reviewLabels[row.status], keys];
    if (!row.cells.length) add([...common, undefined, undefined, undefined, '否', row.reason]);
    for (const cell of row.cells) {
      const marked = row.status === 'changed' && selected.get(row.position)?.has(cell.field);
      add([...common, cell.field, cell.original, cell.proposed, marked ? '是' : '否', row.reason]);
    }
  }
  return book.finish();
}

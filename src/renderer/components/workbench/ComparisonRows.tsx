import React from 'react';
import { comparisonLabels, type ComparedRow } from '../../../shared/types/rowComparison';

function values(row: ComparedRow, side: 'left' | 'right', keyLabel: string) {
  const record = row[side];
  if (!record) return row.status === 'uncertain' ? '尚未读到' : '无此' + keyLabel;
  if (!row.different.length) return JSON.stringify(record);
  return row.different.map(field => field + ' = ' + JSON.stringify(record[field])).join('\n');
}

export function ComparisonRows({ rows, renderStatus, keyLabel = '主键' }: {
  rows: ComparedRow[];
  keyLabel?: '主键' | '业务键';
  renderStatus?: (row: ComparedRow, index: number) => React.ReactNode;
}) {
  return (
    <table className="cbui-table table-fixed">
      <thead><tr><th className="w-24">结果</th><th className="w-1/5">{keyLabel}</th><th>左方</th><th>右方</th></tr></thead>
      <tbody>
        {rows.map((row, i) => (
          <tr key={JSON.stringify(row.key)}>
            <td>{renderStatus ? renderStatus(row, i) : comparisonLabels[row.status]}</td>
            <td className="font-mono-code break-all">{JSON.stringify(row.key)}</td>
            {(['left','right'] as const).map(side => (
              <td key={side}><pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all font-mono-code">{values(row, side, keyLabel)}</pre></td>
            ))}
          </tr>
        ))}
        {!rows.length && <tr><td colSpan={4}>已读取的记录中没有符合条件的结果。</td></tr>}
      </tbody>
    </table>
  );
}

import React, {useRef} from 'react';
import type {DmlPreview} from '../../../shared/types/dmlPreview';
import {Alert, Button, Dialog, DialogBody, DialogFooter} from '../../design-system';

function display(v:string|null) {
  if (v===null) return <i className="text-[var(--cb-muted)]">NULL</i>;
  if (!v) return <i className="text-[var(--cb-muted)]">空文本</i>;
  return <span className="whitespace-pre-wrap break-all">{v}</span>;
}

export function DmlPreviewDialog({preview,sql,onClose}:{preview:DmlPreview;sql:string;onClose:()=>void}) {
  const close=useRef<HTMLButtonElement>(null);
  const remove=preview.kind==='DELETE';
  return <Dialog open title="只读影响预览" width={840} initialFocusRef={close} onClose={onClose}>
    <DialogBody>
      <div className="space-y-3 text-xs">
        <div className="flex items-center gap-2 flex-wrap">
          {preview.production && <strong className="text-[var(--cb-danger)]">生产环境</strong>}
          {preview.readOnly && <span>只读连接</span>}
          <span className="font-mono-code break-all">{preview.kind} · {preview.target}</span>
          <strong>匹配 {preview.matched.toLocaleString('zh-CN')} 行</strong>
        </div>
        {preview.unfiltered && <Alert tone="warning">没有 WHERE 条件，目标范围是整张表。</Alert>}
        <pre className="whitespace-pre-wrap break-all max-h-20 overflow-auto bg-[var(--cb-surface)] p-2">{sql}</pre>
        <p>仅读取当前快照，未执行{remove?'删除':'更新'}。并发修改、权限、触发器、级联和类型转换都可能改变实际影响。</p>
        {preview.matched>0 && <>
          <p className="text-[var(--cb-secondary)]">显示 {preview.rows.length} 行样本{preview.omittedColumns ? '，省略 '+preview.omittedColumns+' 列' : ''}。单值最多 512 个字符，二进制内容不展开。</p>
          <div className="max-h-[45vh] overflow-auto border border-[var(--cb-border)]">
            <table aria-label="匹配样本" className="w-full border-collapse">
              <thead className="sticky top-0 bg-[var(--cb-surface)]"><tr>
                <th className="text-left p-2">{remove?'拟删除':'行'}</th>
                {preview.columns.map(c=><th key={c.name} className="text-left p-2 min-w-32">
                  {c.name}{c.primaryKey?' · 主键':''}
                  {c.proposed!==undefined && <div className="font-normal text-[var(--cb-accent)] mt-1">旧值 → 拟写值</div>}
                </th>)}
              </tr></thead>
              <tbody>{preview.rows.map((row,i)=><tr key={i} className="border-t border-[var(--cb-border)]">
                <td className="p-2 tabular-nums">{i+1}</td>
                {row.map((v,j)=>{
                  const proposed=preview.columns[j].proposed;
                  return <td key={j} className="p-2 align-top font-mono-code max-w-80">
                    {display(v)}
                    {proposed!==undefined && <div className="mt-1 text-[var(--cb-accent)]">→ {display(proposed)}</div>}
                  </td>;
                })}
              </tr>)}</tbody>
            </table>
          </div>
        </>}
      </div>
    </DialogBody>
    <DialogFooter><Button ref={close} onClick={onClose}>关闭预览</Button></DialogFooter>
  </Dialog>;
}

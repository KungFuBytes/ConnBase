import type {ConnectionConfig} from '../../../shared/types/connection';
import type {PanelDraft} from '../../../shared/types/pluginScript';
import {connectionColor,connectionNote,editLabels,editLimits} from '../../../shared/utils/connectionEdits';
import {Alert,Field,Input} from '../../design-system';
import {replaceCredential} from './ConnectionCredentials';

export function applySuggestions(original:ConnectionConfig,draft:PanelDraft):ConnectionConfig{
  const {password,...fields}=draft.fields;
  const next={...original,...fields};
  return password===undefined?next:replaceCredential(next,'password',password);
}

export function EditSummary({original,draft}:{original:ConnectionConfig;draft:PanelDraft}){
  const keys=Object.keys(draft.fields) as (keyof typeof draft.fields)[];
  return <Alert tone="info" className="min-w-0">
    <div className="grid gap-1 min-w-0 text-xs leading-5 break-words">
      <strong className="break-all">{draft.author} 请求编辑「{original.name}」</strong>
      {keys.length>0 && <details open>
        <summary className="cursor-pointer">插件建议 · 原值 → 建议值</summary>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 mt-1">
          {keys.map(key=><div key={key} className="contents">
            <dt>{editLabels[key]}</dt>
            <dd className="break-all">{key==='password'?
              draft.fields.password?'替换密码':'清除密码':
              <><bdi>{original[key]||'未设置'}</bdi> → <bdi>{draft.fields[key]||'清空'}</bdi></>}
            </dd>
          </div>)}
        </dl>
      </details>}
      请核对目标和凭据。保存后才会更改原连接，取消将放弃草稿。
    </div>
  </Alert>;
}

export function connectionAppearanceIssue(form:ConnectionConfig){
  if(form.note!==undefined && !connectionNote(form.note))return '备注不超过 512 个字符，请移除控制字符。';
  if(form.color!==undefined && !connectionColor(form.color))return '标记颜色请使用 # 加 6 位十六进制数字，或留空。';
}

export function ConnectionAppearance({form,suggested,onChange}:{
  form:ConnectionConfig;suggested:boolean;onChange:(patch:Pick<ConnectionConfig,'note'|'color'>)=>void;
}){
  const issue=connectionAppearanceIssue(form);
  return <details open={suggested || !!issue || undefined} className="min-w-0 text-xs text-[var(--cb-secondary)]">
    <summary className="cursor-pointer">备注与标记颜色{form.color && connectionColor(form.color) &&
      <span className="inline-block ml-2 size-2 rounded-full" style={{backgroundColor:form.color}}/>}</summary>
    <div className="grid grid-cols-[minmax(0,1fr)_minmax(145px,32%)] gap-3 mt-2">
      <Field label="备注" hint="仅保存在本机，最多 512 个字符，请勿填写凭据。"
        error={form.note && !connectionNote(form.note)?issue:undefined}>
        <Input value={form.note??''} maxLength={editLimits.note} onChange={e=>onChange({note:e.target.value})}/>
      </Field>
      <Field label="标记颜色" hint="可留空，例如 #3264CD。"
        error={form.color && !connectionColor(form.color)?issue:undefined}>
        <Input value={form.color??''} maxLength={editLimits.color} mono onChange={e=>onChange({color:e.target.value})}/>
      </Field>
    </div>
  </details>;
}

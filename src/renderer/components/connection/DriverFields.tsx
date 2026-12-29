import type { ReactNode } from 'react';
import type { ConnectionSecret, DriverValue } from '../../../shared/types/connection';
import { driverForm, driverHint, driverSecret } from '../../../shared/utils/driverFields';
import { Field, Input, Select, Textarea } from '../../design-system';

type Options=Record<string,DriverValue>;
interface Props {
  plan:ReturnType<typeof driverForm>;
  options?:Options;
  onChange:(options?:Options)=>void;
  credential:(name:ConnectionSecret,placeholder?:string)=>ReactNode;
}

export function DriverFields({plan,options,onChange,credential}:Props) {
  if(!plan.visible.length)return null;
  function change(key:string,value?:DriverValue) {
    const next={...options};
    if(value==='' || value===undefined)delete next[key];
    else next[key]=value;
    onChange(Object.keys(next).length?next:undefined);
  }
  return <fieldset className="grid min-w-0 gap-3 sm:grid-cols-2">
    <legend className="mb-2 text-xs font-medium">连接器参数</legend>
    {plan.visible.map(f=>{
      const value=options?.[f.key];
      const required=plan.required.has(f.key);
      const label=f.label+(required?'（必填）':'');
      const error=plan.errors[f.key];
      const hint=[f.description,driverHint(f)].filter(Boolean).join(' · ');
      if(f.type==='radio')return <fieldset key={f.key} className="sm:col-span-2 min-w-0">
        <legend className="cbui-label break-all">{label}</legend>
        <div className="flex flex-wrap gap-3">
          {[...f.options,...(required?[]:[{label:'未指定',value:''}])].map(o=>
            <label className="flex items-center break-all gap-1" key={o.value}>
              <input type="radio" name={'driver-'+f.key} checked={(value??'')===o.value}
                onChange={()=>change(f.key,o.value)}/>{o.label}
            </label>)}
        </div>
        {f.description && <small className="block break-all text-[var(--cb-muted)]">{f.description}</small>}
        {error && <small role="alert" className="text-[var(--cb-danger)]">{error}</small>}
      </fieldset>;
      return <Field key={f.key} className={'min-w-0 break-all'+(f.type==='textarea'?' sm:col-span-2':'')}
        label={label} hint={hint} error={error && (error.includes(driverHint(f)) ? error : error+'。'+hint)}>
        {f.type==='password'?credential(driverSecret(f.key),f.placeholder):
          f.type==='select'||f.type==='boolean'?
            <Select value={String(value??'')} onChange={e=>{
              const v=e.target.value;
              change(f.key,v && f.type==='boolean'?v==='true':v);
            }}>
              <option value="">{required?'请选择':'未指定'}</option>
              {(f.type==='boolean'?[{value:'true',label:'是'},{value:'false',label:'否'}]:f.options)
                .map(o=><option key={o.value} value={o.value}>{o.label}</option>)}
            </Select>:
          f.type==='textarea'?<Textarea rows={3} value={String(value??'')} placeholder={f.placeholder}
            onChange={e=>change(f.key,e.target.value)}/>:
          f.type==='number'?<Input inputMode="numeric" value={String(value??'')} onChange={e=>{
            const v=e.target.value;
            change(f.key,/^-?\d+$/.test(v) && Number.isSafeInteger(Number(v))?Number(v):v);
          }}/>:
          <Input value={String(value??'')} autoComplete="off" placeholder={f.type==='text'?f.placeholder:undefined}
            onChange={e=>change(f.key,e.target.value)}/>}
      </Field>;
    })}
  </fieldset>;
}

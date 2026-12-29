import React, {useEffect,useState} from 'react';
import {Button,Field,Input,Select} from '../../design-system';
import type {SshForward} from '../../../shared/types/connection';
import {forwardDraft} from '../../../shared/utils/sshForward';
import {getApi} from '../../services/api';

export function SshForwardFields({value,change}:{value?:SshForward;change:(v?:SshForward)=>void}){
  const {port,lan}=value??{};
  const [addresses,setAddresses]=useState<string[]>();
  const [version,refresh]=useState(0);
  const enabled=!!lan;
  useEffect(()=>{
    let live=true;
    setAddresses(undefined);
    if(enabled)void getApi().connections.lanAddresses().then(rows=>{
      if(live)setAddresses(rows);
    }).catch(()=>{if(live)setAddresses([]);});
    return ()=>{live=false;};
  },[enabled,version]);

  return <div className="space-y-2 border-t border-[var(--cb-border)] pt-3">
    <Field label="本地端口" hint="留空自动分配。测试和后台连接始终使用临时端口。">
      <Input type="number" min={1} max={65535} placeholder="自动分配" value={port??''}
        onChange={e=>change(forwardDraft(e.target.value===''?undefined:Number(e.target.value),lan))}/>
    </Field>
    <label className="flex items-center gap-2 cursor-pointer">
      <input type="checkbox" className="cb-connection-check" checked={enabled}
        onChange={e=>change(forwardDraft(port,e.target.checked?{address:'',peer:''}:undefined))}/>
      允许指定局域网设备使用隧道
    </label>
    {lan&&<>
      <div className="flex items-end gap-2">
        <div className="flex-1 min-w-0">
          <Field label="本机局域网地址">
            <Select value={lan.address} onChange={e=>change(forwardDraft(port,{...lan,address:e.target.value}))}>
              <option value="">{!addresses?'正在读取网卡…':addresses.length?'请选择网卡地址':'没有可用的内网 IPv4 地址'}</option>
              {lan.address&&!addresses?.includes(lan.address)&&<option value={lan.address} disabled>
                {lan.address}{addresses?'（已不可用）':''}
              </option>}
              {addresses?.map(ip=><option key={ip} value={ip}>{ip}</option>)}
            </Select>
          </Field>
        </div>
        <Button variant="ghost" size="sm" onClick={()=>refresh(v=>v+1)}>刷新网卡</Button>
      </div>
      <Field label="获准设备 IPv4" hint="仅限同一子网内的一台设备，每次连接前需确认。断开连接或锁定工作台即停止。">
        <Input value={lan.peer} maxLength={15} placeholder="填写对方的内网地址" autoComplete="off"
          onChange={e=>change(forwardDraft(port,{...lan,peer:e.target.value.trim()}))}/>
      </Field>
    </>}
    {(port!==undefined||enabled)&&<p className="text-[var(--cb-warning)] leading-relaxed">
      外部工具须自行登录，工作台的只读限制不适用。{enabled?'请在可信网络中使用并验证数据库 TLS。':''}
    </p>}
  </div>;
}

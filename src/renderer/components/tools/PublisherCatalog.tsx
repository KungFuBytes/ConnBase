import {useEffect,useState} from 'react';
import {createPortal} from 'react-dom';
import {ShieldCheck} from 'lucide-react';
import type {CatalogFeedState,CatalogStatus} from '../../../shared/types/localTools';
import {catalogAddress} from '../../../shared/utils/catalogAddress';
import {formatError} from '../../../shared/utils/formatters';
import {getApi} from '../../services/api';
import {useAppStore} from '../../store/useAppStore';
import {Alert,Button,Dialog,DialogBody,DialogFooter,Field,Input} from '../../design-system';

function time(value:number){
  return new Date(value).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit'});
}

export function PublisherCatalog({busy}:{busy:boolean}){
  const [status,setStatus]=useState<CatalogStatus>();
  const [feed,setFeed]=useState<CatalogFeedState>();
  const [open,setOpen]=useState(false);
  const [draft,setDraft]=useState('');
  const [loading,setLoading]=useState(false);
  const [error,setError]=useState('');
  const [unreadable,setUnreadable]=useState(false);

  useEffect(()=>{
    const api=getApi().tools;
    let live=true,changed=false;
    const off=api.onCatalogFeed((state,applied)=>{
      changed=true;
      setFeed(state);
      if(applied){setStatus(applied);setUnreadable(false);}
    });
    void Promise.all([api.publisherStatus(),api.publisherFeed()]).then(([catalog,source])=>{
      if(!live)return;
      setStatus(current=>current??catalog);
      if(!changed)setFeed(source);
    }).catch(()=>{if(live)setUnreadable(true);});
    return ()=>{live=false;off();};
  },[]);

  async function run(action:'import'|'enable'|'check'|'disable'){
    const store=useAppStore.getState(),api=getApi().tools;
    setLoading(true);
    setError('');
    try{
      if(action==='import'){
        const result=await api.importCatalog();
        if(!result)return;
        setStatus(result);
        setUnreadable(false);
        store.setLocalTools(await api.list());
        if(result.cleanupFailed)setError('插件已停用，但未能清除全部授权记录。请检查 extension-access.json 和写入权限。');
        else store.pushToast({level:'success',title:'已导入第 '+result.serial+' 期发行目录'+
          (result.blocked.length?'，停用 '+result.blocked.length+' 个插件':'')});
      }else{
        const source=action==='check'?await api.checkCatalog():await api.setPublisherFeed(action==='enable'?draft:null);
        if(source){
          setFeed(source);
          if(!source.error)setDraft(source.url??'');
        }
      }
    }catch(err){
      setError(formatError(err).replace(/^Error invoking remote method '[^']+': (?:Error: )?/,''));
    }finally{setLoading(false);}
  }

  const issue=error || (unreadable?'发行目录无法读取，请检查工作台中的目录文件。':feed?.error);
  const blocked=busy||loading||!!feed?.running;
  const changed=draft!==(feed?.url??'');
  const invalid=!!draft&&changed&&!catalogAddress(draft);
  return <>
    <Button size="sm" variant="ghost" disabled={busy} aria-label="发行目录"
      title={issue||'审核记录、自动更新与本地导入'} onClick={()=>{
        setDraft(feed?.url??'');setError('');setOpen(true);
      }}>
      <ShieldCheck/>{issue?'发行目录异常':status?.serial?'发行目录 · '+status.serial:'发行目录'}
    </Button>
    {open&&createPortal(<Dialog open title="发行目录" width={570} icon={<ShieldCheck size={19}/>} onClose={()=>setOpen(false)}>
      <DialogBody>
        <div className="space-y-4">
          <div className="cb-row justify-between gap-3">
            <div>
              <strong>{status?.serial?'第 '+status.serial+' 期':'尚未导入目录'}</strong>
              <p className="text-xs text-[var(--cb-muted)] mt-1">{status?.serial
                ?'已审核 '+status.releases+' 个版本，撤销 '+status.revokedVersions+' 个版本、'+status.revokedKeys+' 把密钥。'
                :'导入签名文件或订阅，以核对第三方插件。'}</p>
            </div>
            <Button disabled={blocked} onClick={()=>void run('import')}>导入本地目录</Button>
          </div>
          <div className="border-t border-[var(--cb-border)] pt-3 space-y-2">
            <div className="cb-row justify-between">
              <strong>自动更新</strong>
              <span role="status" className="text-xs text-[var(--cb-secondary)]">
                {feed?.running?'正在检查…':feed?.invalid?'订阅异常':feed?.url?'已开启':'已关闭'}
              </span>
            </div>
            {feed?.url&&<div className="text-xs text-[var(--cb-muted)]">
              {changed&&<p className="break-all">当前订阅 {feed.url}</p>}
              {feed.checkedAt&&<span>上次核验 {time(feed.checkedAt)}　</span>}
              {feed.nextAt&&<span>下次检查 {time(feed.nextAt)}</span>}
            </div>}
            <Field label="签名目录地址" hint="填写维护者提供的 HTTPS 文件直链，不能包含登录信息、参数或片段。"
              error={invalid?'请输入以 .cbtrust 结尾的 HTTPS 直链。':undefined}>
              <Input type="url" autoComplete="off" spellCheck={false} maxLength={2048}
                placeholder="https://example.org/publishers.cbtrust" value={draft}
                disabled={blocked||feed?.invalid} onChange={e=>{setDraft(e.target.value.trim());setError('');}}/>
            </Field>
            <p className="text-xs text-[var(--cb-secondary)] leading-relaxed">
              解锁时及每 6 小时检查。立即停用已撤销的插件并清除授权，撤销不可回退。插件包另行安装。
            </p>
          </div>
          {issue&&<Alert tone="warning">{issue}</Alert>}
        </div>
      </DialogBody>
      <DialogFooter>
        {feed?.url&&<Button variant="ghost" disabled={busy||loading} onClick={()=>void run('disable')}>关闭订阅</Button>}
        <span className="cb-fill"/>
        <Button onClick={()=>setOpen(false)}>完成</Button>
        {feed?.url&&!changed
          ?<Button variant="primary" disabled={blocked} onClick={()=>void run('check')}>立即检查</Button>
          :<Button variant="primary" disabled={blocked||!feed||feed.invalid||!draft||!changed||invalid}
            onClick={()=>void run('enable')}>{feed?.url?'验证并更换':'验证并订阅'}</Button>}
      </DialogFooter>
    </Dialog>,document.body)}
  </>;
}

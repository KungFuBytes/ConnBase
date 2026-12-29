import {useEffect,useState} from 'react';
import {ShieldCheck} from 'lucide-react';
import type {CatalogStatus} from '../../../shared/types/localTools';
import {formatError} from '../../../shared/utils/formatters';
import {getApi} from '../../services/api';
import {useAppStore} from '../../store/useAppStore';
import {Button} from '../../design-system';

export function PublisherCatalog({busy}:{busy:boolean}){
  const [status,setStatus]=useState<CatalogStatus>();
  const [loading,setLoading]=useState(false);
  const [error,setError]=useState(false);
  useEffect(()=>{
    let active=true;
    getApi().tools.publisherStatus().then(value=>{if(active)setStatus(value);},
      ()=>{if(active)setError(true);});
    return ()=>{active=false;};
  },[]);
  async function update(){
    const store=useAppStore.getState(),api=getApi().tools;
    setLoading(true);
    try{
      const result=await api.importCatalog();
      if(!result)return;
      setStatus(result);
      setError(false);
      store.setLocalTools(await api.list());
      store.pushToast({level:'success',title:'已导入第 '+result.serial+' 期发行目录'+
        (result.blocked.length?'，停用 '+result.blocked.length+' 个插件':'')});
    }catch(err){
      store.pushToast({level:'error',title:formatError(err).replace(/^Error invoking remote method '[^']+': (?:Error: )?/,'')});
    }finally{setLoading(false);}
  }
  const title=status?.serial?'已审核 '+status.releases+' 个版本，撤销 '+status.revokedVersions+' 个版本、'+
    status.revokedKeys+' 把密钥。导入新版目录以更新。':'导入第三方工具的审核与撤销记录（.cbtrust）';
  return <Button size="sm" variant="ghost" disabled={busy || loading} title={title}
    aria-label="导入发行目录" onClick={update}>
    <ShieldCheck/>{error?'发行目录异常':status?.serial?'发行目录 · '+status.serial:'导入发行目录'}
  </Button>;
}

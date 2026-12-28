import {useEffect,useState} from 'react';
import type {ActiveConnectionState} from '../../../shared/types/connection';
import {getApi} from '../../services/api';

// Fetch database names only for the active query tab. Completion itself never executes SQL.
export function useCatalogDatabases(connectionId:string,session?:ActiveConnectionState) {
  const [attempt,retry]=useState(0);
  const [result,setResult]=useState<{
    session:ActiveConnectionState; names:string[]; error?:string;
  }>();
  useEffect(()=>{
    if (session?.status!=='connected') return;
    let alive=true,pending=true;
    const requestId=crypto.randomUUID();
    const request={connectionId,requestId};
    const api=getApi().sql;
    const fail=(error:string)=>{if (alive) setResult({session,names:[],error});};
    void api.catalog({...request,action:'databases'}).then(r=>{
      if (!alive) return;
      if (r.kind==='names') setResult({session,names:r.names});
      else fail(r.kind==='error'?r.message:'库名暂不可用。');
    }).catch(()=>fail('无法读取库名，请检查连接。')).finally(()=>{pending=false;});
    return ()=>{
      alive=false;
      if (pending) void api.catalog({...request,action:'cancel'}).catch(()=>{});
    };
  },[connectionId,session,attempt]);
  const current=result?.session===session ? result : undefined;
  return {names:current?.names??[],error:current?.error,retry:()=>retry(i=>i+1)};
}

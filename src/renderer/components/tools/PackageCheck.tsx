import {useState} from 'react';
import type {LocalTool,PackageReceipt} from '../../../shared/types/localTools';
import {getApi} from '../../services/api';
import {PluginSpec} from './PluginInfo';

export function PackageCheck({item}:{item:LocalTool}) {
  const [result,setResult]=useState<PackageReceipt>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState(false);
  async function verify() {
    setBusy(true);
    setResult(undefined);
    setError(false);
    try { setResult(await getApi().tools.verifyPackage(item.id,item.version)); }
    catch { setError(true); }
    finally { setBusy(false); }
  }
  return <div className="pc-inspection">
    <button className="ct-link" type="button" disabled={busy} onClick={verify}>
      {busy?'核验中…':result?'重新核验':'核验来源与权限'}
    </button>
    {error && <p className="px-warning" role="alert">无法核验本机归档，请检查版本、签名和文件完整性。原文件已保留。</p>}
    {result && <>
      <button className="ct-link ml-3" type="button" onClick={()=>setResult(undefined)}>收起</button>
      <div role="status" className="text-xs break-words select-text mt-2">
        <p>{result.source}{!result.publisher && <> · {result.signed?'驱动签名有效，运行时可访问本机文件、网络及该连接凭据':'已核对安装时摘要，未验证作者签名'}</>}</p>
        <code className="ex-sha">SHA-256 · {result.sha256}</code>
      </div>
      <div className="grid gap-2 text-xs mt-2 select-text [overflow-wrap:anywhere] sm:grid-cols-[auto_minmax(0,1fr)]">
        <PluginSpec item={item}/>
      </div>
    </>}
  </div>;
}

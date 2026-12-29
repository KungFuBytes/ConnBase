import type {ConnectionConfig,SshForward} from '../types/connection';

/** Only literal, canonical RFC 1918 IPv4 endpoints are eligible for a LAN listener. */
export function privateAddress(value:unknown):value is string{
  if(typeof value!=='string'||value.length>15)return false;
  const parts=value.split('.');
  if(parts.length!==4||!parts.every(n=>/^(0|[1-9][0-9]{0,2})$/.test(n)&&Number(n)<256))return false;
  const [a,b]=parts.map(Number);
  return a===10||a===172&&b>=16&&b<=31||a===192&&b===168;
}

export function forwardIssue(config:ConnectionConfig,file=false){
  const spec=config.sshForward;
  if(spec===undefined)return '';
  if(!config.host.trim()||!Number.isInteger(config.port)||config.port<1||config.port>65535)
    return '请填写转发目标的主机和端口。';
  if(!config.ssh.enabled||config.ssh.sharedFrom||file||config.type==='sqlite'||
     config.type==='mongodb'&&(config.uri||config.savedSecrets?.includes('uri')))
    return '固定端口和局域网转发仅支持直接配置的最后一跳 SSH，请使用主机和端口连接。';
  if(!spec||typeof spec!=='object'||Array.isArray(spec)||Object.keys(spec).some(k=>k!=='port'&&k!=='lan')||
     spec.port===undefined&&spec.lan===undefined)return 'SSH 转发设置无效。';
  if(spec.port!==undefined&&(!Number.isInteger(spec.port)||spec.port<1||spec.port>65535))
    return '本地端口应为 1 至 65535 之间的整数，留空可自动分配。';
  const lan=spec.lan;
  if(lan!==undefined&&(!lan||Object.keys(lan).length!==2||!privateAddress(lan.address)||
      !privateAddress(lan.peer)||lan.address===lan.peer))
    return '请选择本机局域网地址，填写另一台获准设备的内网 IPv4 地址。';
  return '';
}

export function forwardDraft(port:number|undefined,lan?:SshForward['lan']):SshForward|undefined{
  if(port===undefined&&!lan)return;
  return {...(port!==undefined?{port}:{}),...(lan?{lan}:{})};
}

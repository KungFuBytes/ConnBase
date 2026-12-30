import type {NetworkService,PanelNetworkCommand} from '../../../sdk';
import {isNetworkService} from '../types/localTools';

export function validNetworkId(id:unknown):id is string{
  return typeof id==='string' && /^[a-zA-Z0-9_-]{1,80}$/.test(id);
}

// Use precisely the URL shown to the user. No normalization of suspicious aliases or credentials.
export function networkTarget(input:unknown):{service:NetworkService;command:PanelNetworkCommand}|undefined{
  if(!input || typeof input!=='object' || Array.isArray(input))return;
  const cmd=input as Record<string,unknown>,keys=Object.keys(cmd);
  const {url,method,body}=cmd;
  if(!keys.includes('method') || !keys.includes('url') || typeof url!=='string' || !url.startsWith('https://') ||
    url.length>1024 || /[^\x21-\x7e]|[\\#]|%(?![\da-f]{2})/i.test(url))return;
  let target:URL;
  try{target=new URL(url);}catch{return;}
  const service='network:'+target.origin;
  if(!isNetworkService(service) || target.username || target.password || (target.href!==url && target.origin!==url))return;
  if((method==='GET' || method==='HEAD') && keys.length===2)return {service,command:{url,method}};
  if(method==='POST' && keys.length===3 && keys.includes('body') && typeof body==='string' &&
    body.length<=2048 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(body) &&
    new TextEncoder().encode(body).length<=2048)return {service,command:{url,method,body}};
}

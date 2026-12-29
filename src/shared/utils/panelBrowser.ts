import type {BrowserService} from '../../../sdk';
import {isBrowserService} from '../types/localTools';

export type BrowserTarget={service:BrowserService;url:string};

// Compare the literal authority before URL parsing can normalize credentials, ports or IP spellings.
// The consent view and the OS always receive the same serialized address.
export function browserTarget(value:unknown):BrowserTarget|undefined{
  if(typeof value!=='string' || value.length>4096 ||
    /[\s\\"<>\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]|%(?:00|0a|0d)|%(?![\da-f]{2})/i.test(value))return;
  const origin=/^https?:\/\/[^/?#]+/.exec(value)?.[0];
  if(!origin)return;
  const service='browser:'+origin;
  if(!isBrowserService(service))return;
  try{
    const url=new URL(value);
    if(url.origin!==origin || url.username || url.password || url.href.length>4096)return;
    return {service,url:url.href};
  }catch{return;}
}

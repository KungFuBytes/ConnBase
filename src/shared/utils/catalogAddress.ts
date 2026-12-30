/** Show and fetch the exact same URL. Only stable, credential-free HTTPS file links. */
export function catalogAddress(value:unknown):string|undefined {
  if(typeof value!=='string'||value.length>2048||!/^https:\/\/[a-z0-9.[\]:-]+\/[A-Za-z0-9._~/-]+\.cbtrust$/.test(value))return;
  try{
    const url=new URL(value);
    if(url.href===value && !url.pathname.includes('//') && !url.hostname.endsWith('.'))return value;
  }catch{ /* Invalid URL. */ }
}

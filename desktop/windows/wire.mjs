// WebView2 transports JSON. Keep binary values distinct from normal arrays and reserved-looking user data.
export function encode(data) {
  const binary=[];
  function copy(value,path) {
    if(value instanceof Uint8Array || value instanceof ArrayBuffer) {
      const bytes=new Uint8Array(value);
      let raw='';
      for(let i=0;i<bytes.length;i+=8192)raw+=String.fromCharCode(...bytes.subarray(i,i+8192));
      binary.push(path);
      return btoa(raw);
    }
    if(!value || typeof value!=='object' || value instanceof Date)return value;
    if(Array.isArray(value))return value.map((v,i)=>copy(v,[...path,i]));
    return Object.fromEntries(Object.entries(value).map(([key,v])=>[key,copy(v,[...path,key])]));
  }
  const payload=copy(data,[]);
  return binary.length ? {...payload,binary}:payload;
}
export function decode(data) {
  if(!Array.isArray(data?.binary))return data;
  for(const path of data.binary) {
    if(!Array.isArray(path)||path.length<2||path.length>100||!['args','result'].includes(path[0]))throw Error('无效的二进制参数');
    let item=data;
    for(const key of path.slice(0,-1)) {
      if(!item||typeof item!=='object'||!Object.hasOwn(item,key))throw Error('无效的二进制路径');
      item=item[key];
    }
    const key=path.at(-1);
    if(!item || typeof item!=='object'||!Object.hasOwn(item,key)||typeof item[key]!=='string')throw Error('无效的二进制内容');
    item[key]=Uint8Array.from(atob(item[key]),c=>c.charCodeAt(0));
  }
  return data;
}

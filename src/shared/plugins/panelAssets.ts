export const maxPanelAssets=64;
export const maxAssetBytes=1024*1024;
export const maxPanelPackage=4*1024*1024;
const mime:Record<string,string>={
  js:'text/javascript',mjs:'text/javascript',css:'text/css',txt:'text/plain',json:'application/json',
  png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',webp:'image/webp',gif:'image/gif',svg:'image/svg+xml',
  woff:'font/woff',woff2:'font/woff2',
};
export function assetType(path:string){
  return mime[path.slice(path.lastIndexOf('.')+1)];
}

export function isAssetPath(path:unknown):path is string{
  if(typeof path!=='string' || path.length>160 || !path.startsWith('assets/'))return false;
  const parts=path.split('/');
  return parts.length<=6 && parts.every(part=>/^[a-zA-Z0-9_][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]+)*$/.test(part) &&
    !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part)) &&
    /\.(?:js|mjs|css|txt|json|png|jpg|jpeg|webp|gif|svg|woff|woff2)$/.test(path);
}
export function validAssetList(input:unknown):input is string[]{
  return Array.isArray(input) && input.length>0 && input.length<=maxPanelAssets && Array.from(input).every(isAssetPath) &&
    new Set(input.map(p=>p.toLowerCase())).size===input.length;
}
export function validAssetContent(path:string,content:Uint8Array){
  if(!isAssetPath(path) || !content.length || content.length>maxAssetBytes)return false;
  if(!/\.(js|mjs|css|txt|json|svg)$/.test(path))return true;
  try{
    return !content.includes(0) && !!new TextDecoder('utf-8',{fatal:true}).decode(content).trim();
  }catch{return false;}
}

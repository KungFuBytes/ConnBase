import {randomUUID} from 'node:crypto';
import type {Session} from 'electron';
import {assetType,isAssetPath} from '../../shared/plugins/panelAssets';

export const assetScheme='cb-asset';

// One opaque authority per panel session. A URL from another panel never resolves here.
export class PanelAssets {
  readonly base=!process.versions.electron && process.env.CONNBASE_NATIVE_SHELL
    ? 'https://p-'+randomUUID()+'.assets.connbase.invalid/' : assetScheme+'://p-'+randomUUID()+'/';
  private alive=true;
  constructor(private files:ReadonlyMap<string,Buffer>){}

  accepts(url:string,method:string){
    if(!this.alive || method!=='GET' || !url.startsWith(this.base))return false;
    const path=url.slice(this.base.length);
    return isAssetPath(path) && this.files.has(path);
  }
  read(path:unknown){
    const bytes=this.alive && isAssetPath(path) && this.files.get(path);
    if(!bytes || typeof path!=='string')throw Error('资源未声明或已失效');
    return {bytes:new Uint8Array(bytes),mime:assetType(path)};
  }
  install(session:Session){
    if(!this.files.size)return;
    if('stageAssets' in session && typeof session.stageAssets==='function') {
      session.stageAssets([...this.files].map(([path,bytes])=>({url:this.base+path,mime:assetType(path),bytes:bytes.toString('base64')})));
      return;
    }
    session.protocol.handle(assetScheme,request=>{
      if(!this.accepts(request.url,request.method))return new Response(null,{status:404});
      const {bytes,mime}=this.read(request.url.slice(this.base.length));
      return new Response(bytes,{headers:{
        'Content-Type':mime,'X-Content-Type-Options':'nosniff','Cache-Control':'no-store',
        'Access-Control-Allow-Origin':'*','Cross-Origin-Resource-Policy':'cross-origin',
        'Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; sandbox",
      }});
    });
  }
  dispose(session:Session){
    this.alive=false;
    if('stageAssets' in session && typeof session.stageAssets==='function')session.stageAssets([]);
    else if(this.files.size)session.protocol.unhandle(assetScheme);
    this.files=new Map();
  }
}

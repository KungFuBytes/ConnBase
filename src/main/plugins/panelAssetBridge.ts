import {ipcRenderer} from 'electron';
import {isAssetPath} from '../../shared/plugins/panelAssets';

// Executes in the opaque guest. Keep CSS URLs relative to the sheet, even for nested imports.
export const styleBridge='<script>('+function localSheets(){
  const base=document.baseURI;
  const inline=(link:HTMLLinkElement)=>{
    if(!link.relList.contains('stylesheet') || !link.href.startsWith(base) ||
       !link.href.endsWith('.css') || link.integrity || link.relList.contains('alternate'))return;
    const sheet=document.createElement('style');
    for(const attr of Array.from(link.attributes)){
      if(['id','media','title','class','disabled'].includes(attr.name)||attr.name.startsWith('data-'))
        sheet.setAttribute(attr.name,attr.value);
    }
    // Native @import resolves relative images/fonts from the package directory, not panel.html.
    sheet.textContent='@import url('+JSON.stringify(link.href)+');';
    const disabled=link.disabled;
    link.replaceWith(sheet);
    if(disabled && sheet.sheet)sheet.sheet.disabled=true;
  };
  const observer=new MutationObserver(changes=>{
    for(const change of changes){
      for(const node of Array.from(change.addedNodes)){
        if(node instanceof HTMLLinkElement && node.isConnected)inline(node);
      }
    }
  });
  observer.observe(document.documentElement,{subtree:true,childList:true});
  document.addEventListener('DOMContentLoaded',()=>observer.disconnect(),{once:true});
}.toString()+')()</script>';

export function installPanelAssets(frame:HTMLIFrameElement,assets:string[]){
  const pending=new Set<string>();
  let start=0,count=0;
  window.addEventListener('message',async event=>{
    if(event.source!==frame.contentWindow || event.origin!=='null' || event.data?.type!=='connbase.readAsset')return;
    const {id,path}=event.data;
    if(typeof id!=='string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id) || pending.has(id))return;
    const respond=(out:object)=>frame.contentWindow?.postMessage({type:'connbase.assetResult',id,...out},'*');
    if(Object.keys(event.data).length!==3 || !isAssetPath(path) || !assets.includes(path))
      return respond({error:'资源路径无效或不在本包清单中'});
    const now=performance.now();
    if(now-start>=1000){start=now;count=0;}
    if(pending.size>=4 || ++count>32)return respond({error:'资源读取繁忙'});
    pending.add(id);
    try{respond(await ipcRenderer.invoke('panels:asset',path));}
    catch{respond({error:'资源不可用，请检查面板状态'});}
    finally{pending.delete(id);}
  });
}

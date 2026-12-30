import {encode,decode} from './wire.mjs';
// The parent webview is trusted. Plugin documents live in separate sandboxed frames.
const handlers = new Map();
const calls = new Map();
let seq=0;
const transport=window.chrome.webview;
// JSON turns omitted positional arguments into null. Preserve that distinction at the IPC boundary.
function post(channel,args,id){
  const omitted=[];
  args.forEach((value,index)=>{if(value===undefined)omitted.push(index)});
  const message=encode({channel,args,id,omitted});
  // Match the native receiver's WebMessageAsJson limit before it drops the request.
  if(JSON.stringify(message).length>33554432)throw Error('单次请求过大，请减少数据量或分批处理。');
  transport.postMessage(message);
}
transport.addEventListener('message',({data})=>{
  decode(data);
  if(data.id!==undefined){
    const call=calls.get(data.id);
    if(!call)return;
    calls.delete(data.id);
    if(data.error)call.reject(new Error(data.error));else call.resolve(data.result);
    return;
  }
  for(const fn of handlers.get(data.channel)??[])fn({},...data.args);
});
export const ipcRenderer={
  invoke(channel,...args){
    return new Promise((resolve,reject)=>{
      const id=++seq;
      calls.set(id,{resolve,reject});
      try{post(channel,args,id)}
      catch(error){calls.delete(id);reject(error)}
    });
  },
  send(channel,...args){post(channel,args)},
  on(channel,fn){if(!handlers.has(channel))handlers.set(channel,new Set());handlers.get(channel).add(fn);return this},
  once(channel,fn){const call=(...args)=>{this.removeListener(channel,call);fn(...args)};return this.on(channel,call)},
  removeListener(channel,fn){handlers.get(channel)?.delete(fn);return this},
  off(channel,fn){return this.removeListener(channel,fn)}
};
export const contextBridge={exposeInMainWorld(key,api){Object.defineProperty(window,key,{value:api})}};
export const webUtils={getPathForFile(){throw Error('请通过文件选择框授权本次读取。')}};
if(__MAIN__) contextBridge.exposeInMainWorld('connbaseDesktop',Object.freeze({data:__DATA__,manage:()=>ipcRenderer.invoke('desktop:manage')}));

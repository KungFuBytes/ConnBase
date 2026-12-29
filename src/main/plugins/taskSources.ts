import {randomUUID} from 'node:crypto';
import {pluginCatalog} from '../../shared/plugins/catalog';
import type {LocalTool} from '../../shared/types/localTools';
import {snapshotLimits,taskViews,type SnapshotRequest} from '../../shared/types/pluginSnapshot';
import type {ScriptResult} from '../../shared/types/pluginScript';
import {requireValid} from '../tools/localToolPackage';
import {identity} from './extensionGrants';
import {resolveMembers} from './extensionProgram';

interface Output {
  producer:LocalTool;
  type:ScriptResult['type'];
  text:string;
  check():void;
}
const expired='任务结果已失效，请重新运行来源工具。';

/** Only successful desktop runs can create a source. Do not retain inputs, pages or credentials. */
export class TaskSources {
  private outputs=new Map<string,Output>();

  constructor(private list:()=>LocalTool[],private owner:()=>object|undefined){}

  capture(ref:SnapshotRequest['tool'],result:ScriptResult,access:()=>void):string|undefined {
    const all=this.list(),owner=this.owner();
    if(!owner || !taskViews(all,ref.id,result.type).length)return;
    const text=JSON.stringify({kind:'task',source:ref.id,result});
    if(Buffer.byteLength(text)>snapshotLimits.bytes)return;
    const producer=all.find(t=>t.id===ref.id && t.version===ref.version && t.scriptHash===ref.scriptHash);
    requireValid(producer,expired);
    const signature=(t:LocalTool,tools:LocalTool[])=>[t,...resolveMembers(t,tools)].map(identity).join('/');
    const initial=signature(producer,all);
    const source=randomUUID();
    const check=()=>{
      requireValid(this.owner()===owner,expired);
      access();
      const tools=this.list(),tool=tools.find(t=>t.id===producer.id);
      requireValid(tool && pluginCatalog(tools).some(t=>t.id===tool.id && t.available && t.kind==='tool') &&
        signature(tool,tools)===initial,expired);
    };
    check();
    if(this.outputs.size>=32)this.outputs.delete(this.outputs.keys().next().value!);
    this.outputs.set(source,{producer,type:result.type,text,check});
    return source;
  }

  read(source:string){
    const item=this.outputs.get(source);
    requireValid(item,expired);
    const check=()=>{
      requireValid(this.outputs.get(source)===item,expired);
      try{item.check();}catch{this.forget(source);throw Error(expired);}
    };
    check();
    return {...item,check};
  }

  invalidate(){
    for(const [key,output] of this.outputs){
      try{output.check();}catch{this.forget(key);}
    }
  }

  forget(source:string){this.outputs.delete(source);}
  clear(){this.outputs.clear();}
}

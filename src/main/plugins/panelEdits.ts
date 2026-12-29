import {randomUUID} from 'node:crypto';
import {isIP} from 'node:net';
import {domainToASCII} from 'node:url';
import type {EditCommand,EditField,EditFields,WorkspaceResult} from '../../../sdk';
import type {ConnectionConfig} from '../../shared/types/connection';
import type {DriverProfile} from '../../shared/types/localTools';
import type {EditAnswer,EditRoute} from '../../shared/types/pluginScript';
import {fieldDefinition} from '../../shared/utils/connectionEdits';
import {workspaceService} from '../../shared/utils/panelWorkspace';

export interface EditTarget {
  config:ConnectionConfig;
  profile:Pick<DriverProfile,'kind'|'transport'>;
  driverRevision:string;
}

export function editFields({config,profile}:EditTarget):EditField[]{
  const keys:(keyof EditFields)[]=['name','note','color'];
  const {kind,transport}=profile;
  if(transport!=='file' && !(kind==='mongodb' && config.savedSecrets?.includes('uri'))){
    keys.push('host','port');
    if(!(kind==='elasticsearch' && config.savedSecrets?.includes('apiKey'))){
      keys.push('username');
      if(!(kind==='ssh' && config.sshAuthMethod==='privateKey'))keys.push('password');
    }
    if(kind==='mongodb' || kind==='sql')keys.push('database');
  }
  return keys.map(fieldDefinition);
}

function hostname(value:string){
  if(isIP(value))return !value.includes('%');
  if(/[^a-zA-Z0-9.\p{L}\p{N}-]/u.test(value))return false;
  const host=domainToASCII(value);
  return host.length<=253 && !isIP(host) && host.split('.').every(label=>
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}

type Source={key:string;live():boolean;send(message:EditRoute):void};
type Choice={ticket:string;id:string;revision:string;driver:string;expires:number};
type Session={request:string;source:Source;choice?:Choice};
type Pending=Session & {timer:ReturnType<typeof setTimeout>;resolve(result:WorkspaceResult):void};
const expired='连接、插件或授权已变化，请重新选择连接';
const busy='请先关闭已打开的连接编辑器或选择窗口';
const clock=()=>performance.now();

// Only the trusted shell supplies a saved ID. The guest sees a short-lived handle bound to its surface.
export class PanelEdits {
  private choices=new Map<string,Choice>();
  private pending?:Pending;
  private editor?:Session & {choice:Choice};

  constructor(private lookup:(id:string)=>EditTarget|undefined){}

  private current(choice:Choice){
    const target=this.lookup(choice.id);
    return target?.config.id===choice.id && target.config.updatedAt===choice.revision &&
      target.driverRevision===choice.driver?target:undefined;
  }

  request(source:Source,command:EditCommand):Promise<WorkspaceResult>{
    const fail=(error:string)=>Promise.resolve({error});
    if(this.pending || this.editor)return fail(busy);
    if(workspaceService(command)!=='connections:edit' || !source.live())return fail(expired);
    let choice:Choice|undefined;
    const request=randomUUID();
    let message:EditRoute;
    if(command.op==='getEditFields'){
      this.choices.delete(source.key);
      message={op:'chooseConnection',request};
    }else{
      choice=this.choices.get(source.key);
      if(!choice || choice.ticket!==command.ticket)return fail(expired);
      const target=this.current(choice);
      if(!target || choice.expires<=clock()){
        this.choices.delete(source.key);
        return fail(expired);
      }
      const fields=command.fields??{};
      const allowed=new Set<string>(editFields(target).map(f=>f.key));
      if(Object.keys(fields).some(key=>!allowed.has(key)))return fail('有字段不适用于当前连接方式');
      if(fields.host!==undefined && !hostname(fields.host))return fail('请单独填写主机名或 IP 地址');
      this.choices.delete(source.key);
      message={op:'editConnection',request,id:choice.id,revisionAt:choice.revision,fields};
    }
    return new Promise<WorkspaceResult>(resolve=>{
      const timer=setTimeout(()=>{
        if(this.pending?.request===request)this.cancel(source.key);
      },choice?10000:120000);
      this.pending={source,request,choice,resolve,timer};
      try{source.send(message);}catch{this.cancel(source.key);}
    });
  }

  // Acknowledgements arrive exclusively through the owner's authenticated main-frame IPC.
  answer(request:string,answer:EditAnswer):boolean{
    if(answer.op==='closed'){
      if(this.editor?.request!==request)return false;
      this.editor=undefined;
      return true;
    }
    const pending=this.pending;
    if(!pending || pending.request!==request)return false;
    const {source,choice,resolve}=pending;
    this.pending=undefined;
    clearTimeout(pending.timer);
    if(answer.op==='cancel' || answer.op==='busy'){
      resolve(answer.op==='cancel'?{value:null}:{error:busy});
      return true;
    }
    try{
      if(source.live()){
        if(!choice && answer.op==='select' && typeof answer.id==='string' && answer.id){
          const target=this.lookup(answer.id);
          if(target && target.config.id===answer.id && target.config.updatedAt===answer.revision){
            const ticket=randomUUID();
            this.choices.set(source.key,{ticket,id:answer.id,revision:answer.revision,driver:target.driverRevision,
              expires:clock()+300000});
            resolve({value:{ticket,fields:editFields(target)}});
            return true;
          }
        }
        if(choice && answer.op==='opened' && this.current(choice)){
          this.editor={source,request,choice};
          resolve({value:{opened:true}});
          return true;
        }
      }
    }catch{/* Never pass store errors, configuration values or credentials to a guest. */}
    resolve({error:expired});
    this.withdraw(pending);
    return false;
  }

  // Do not test or persist a draft after revoke, replacement or another edit to this connection.
  requireDraft(request:string,id:string){
    const lease=this.editor;
    if(!lease || lease.request!==request || lease.choice.id!==id || !lease.source.live() || !this.current(lease.choice))
      throw Error(expired);
  }

  private withdraw({source,request}:Session){
    try{source.send({op:'cancelEdit',request});}catch{/* Host already closed. */}
  }

  cancel(key:string){
    this.choices.delete(key);
    if(this.pending?.source.key===key){
      const pending=this.pending;
      this.pending=undefined;
      clearTimeout(pending.timer);
      pending.resolve({error:expired});
      this.withdraw(pending);
    }
    if(this.editor?.source.key===key){
      const editor=this.editor;
      this.editor=undefined;
      this.withdraw(editor);
    }
  }
}

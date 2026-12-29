import {randomUUID} from 'node:crypto';
import type {PanelAiEvent} from '../../shared/types/pluginScript';
import type {WorkspaceResult} from '../../../sdk';
import type {PanelAiCommand,PanelRecommendation} from '../../../sdk';
import type {PanelAiDraft,PanelSuggestions} from '../../shared/types/pluginScript';
import {resolveRecommendations,validPanelAi} from '../../shared/utils/panelAi';

import {actionGrants,parseGrant} from '../../shared/utils/pluginActions';
import type {LocalTool} from '../../shared/types/localTools';
import type {ExtensionGrants} from './extensionGrants';
type Open=Extract<PanelAiCommand,{op:'openConversation'}>;
type Guard=()=>boolean;
type Computation=Guard & {actions?:Array<{id:string;label:string}>};

// Keep the exact set shown in the preview. Adding a grant cannot extend an open conversation.
export function pinComputation(tool:LocalTool,grants:Pick<ExtensionGrants,'pin'>):Computation|undefined{
  const keys=actionGrants(tool.extension,'ai');
  if(!keys.length){
    const allowed=grants.pin(tool,'ai');
    return allowed()?allowed:undefined;
  }
  const checks=keys.map(key=>({key,pin:grants.pin(tool,key)}));
  const authorized=checks.filter(item=>item.pin());
  if(!authorized.length)return;
  const inactive=checks.filter(check=>!authorized.includes(check));
  const actions=authorized.map(({key})=>{
    const {id,label}=parseGrant(tool,key).action;
    return {id,label};
  });
  return Object.assign(()=>authorized.every(item=>item.pin()) &&
    inactive.every(({key})=>!grants.pin(tool,key)()),{actions});
}
interface Surface {
  toolId:string;
  name:string;
  viewId:string|null;
  defaults?:PanelRecommendation[];
  live:Guard;
  pin:()=>Guard;
  compute:()=>Computation|undefined;
  expired:(id:string)=>void;
}
interface Suggestions {
  generation:string;
  rows:ReturnType<typeof resolveRecommendations>;
  context:string;
  valid:Guard;
}
interface Session {
  key:string;
  draft:PanelAiDraft;
  valid:Guard;
  runs:Set<AbortController>;
}
const expired='原面板已关闭或授权已变化，请从面板重新发起。';
function valid(guard:Guard){
  try{return guard();}catch{return false;}
}

// Only the trusted shell receives a session id. The panel can supply data, never the recipient,
// the execution target, or a reference to an earlier conversation.
export class PanelAi {
  private surfaces=new Map<string,Surface>();
  private lists=new Map<string,Suggestions>();
  private sessions=new Map<string,Session>();

  attach(key:string,surface:Surface){
    this.detach(key);
    this.surfaces.set(key,surface);
  }

  bind(key:string,surface:Omit<Surface,'expired'>,send:(event:PanelAiEvent)=>void){
    this.attach(key,{...surface,expired:id=>send({expired:id})});
    return (command:PanelAiCommand):WorkspaceResult=>{
      if(command.op!=='openConversation'){
        this.update(key,command);
        send({refresh:key});
        return {value:null};
      }
      const draft=this.open(key,command);
      try{send({draft});}
      catch(error){this.release(draft.id);throw error;}
      return {value:{opened:true}};
    };
  }

  private source(key:string){
    const source=this.surfaces.get(key);
    if(!source || !valid(source.live) || !source.pin()())throw Error(expired);
    return source;
  }

  private publish(key:string,source:Surface,context:Record<string,unknown>,items=source.defaults??[]){
    const rows=resolveRecommendations(items,context);
    const granted=source.pin();
    const list={generation:randomUUID(),rows,context:JSON.stringify(context),valid:()=>granted() && source.live()};
    this.lists.set(key,list);
    return list;
  }

  update(key:string,command:Exclude<PanelAiCommand,Open>){
    if(!validPanelAi(command))throw Error('请检查推荐问题与快照');
    const source=this.source(key);
    if(command.op==='clearRecommendations')this.publish(key,source,{},[]);
    else this.publish(key,source,command.context,command.items);
  }

  suggestions(key:string):PanelSuggestions|undefined{
    const source=this.surfaces.get(key);
    if(!source || !valid(source.live) || !source.pin()())return;
    const list=this.lists.get(key)??this.publish(key,source,{});
    if(!valid(list.valid) || !list.rows.length)return;
    return {name:source.name,generation:list.generation,items:list.rows.map(({id,label})=>({id,label}))};
  }

  select(key:string,generation:string,id:string){
    const source=this.source(key);
    const list=this.lists.get(key);
    const row=list?.rows.find(item=>item.id===id);
    if(!list || !row || list.generation!==generation || !valid(list.valid))throw Error('推荐已更新，请重新打开 AI。');
    return this.open(key,{op:'openConversation',title:row.label,prompt:row.prompt,context:JSON.parse(list.context),
      mode:source.compute()?'agent':'ask',send:true});
  }

  open(key:string,command:Open):PanelAiDraft{
    if(!validPanelAi(command))throw Error('请检查问题与快照');
    const source=this.source(key);
    const granted=source.pin();
    const mode=command.mode??'ask';
    const compute=mode==='agent'?source.compute():undefined;
    if(mode==='agent' && (!compute || !valid(compute)))throw Error('请单独授权本插件的 AI 计算工具');
    this.invalidate();
    if(this.sessions.size>=16)throw Error('已有 16 个面板会话，请先删除不用的会话');
    const draft=Object.freeze({id:randomUUID(),toolId:source.toolId,name:source.name,viewId:source.viewId,
      ...(compute?.actions && {actions:compute.actions}),
      title:command.title,prompt:command.prompt,context:JSON.stringify(command.context),mode,send:command.send===true});
    this.sessions.set(draft.id,{key,draft,runs:new Set(),
      valid:()=>source.live() && granted() && (!compute || compute())});
    return draft;
  }

  resolve(id:string){
    const session=this.sessions.get(id);
    if(!session || !valid(session.valid)){
      this.release(id);
      throw Error(expired);
    }
    return session.draft;
  }

  watch(id:string,run:AbortController){
    this.resolve(id);
    const runs=this.sessions.get(id)!.runs;
    runs.add(run);
    return ()=>runs.delete(run);
  }

  release(id:string){
    const session=this.sessions.get(id);
    if(!session)return;
    this.sessions.delete(id);
    for(const run of session.runs)run.abort();
    this.surfaces.get(session.key)?.expired(id);
  }

  invalidate(){
    for(const [key,list] of this.lists)if(!valid(list.valid))this.lists.delete(key);
    for(const [id,session] of this.sessions)if(!valid(session.valid))this.release(id);
  }

  detach(key:string){
    this.lists.delete(key);
    for(const [id,session] of this.sessions)if(session.key===key)this.release(id);
    this.surfaces.delete(key);
  }
}

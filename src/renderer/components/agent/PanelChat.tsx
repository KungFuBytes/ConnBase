import React,{useEffect,useRef,useState} from 'react';
import {CornerDownLeft,MessagesSquare} from 'lucide-react';
import {create} from 'zustand';
import type {PanelAiDraft,PanelSuggestions} from '../../../shared/types/pluginScript';
import {getApi,isElectronAvailable} from '../../services/api';
import {useAppStore} from '../../store/useAppStore';
import {Button} from '../../design-system';
import type {Conversation} from './agentSessions';

// The shell associates the opaque surface token with the actual tab for its mounted lifetime.
const useTokens=create<Record<string,string>>(()=>({}));
export function trackSurface(tab:string,token:string){
  useTokens.setState({[tab]:token});
  return ()=>{
    const next={...useTokens.getState()};
    if(next[tab]===token){delete next[tab];useTokens.setState(next,true);}
  };
}

export function usePanelChat(open:(panel:PanelAiDraft)=>void,expire:(id:string)=>void){
  const panelOpen=useAppStore(s=>s.agentPanelOpen);
  const tab=useAppStore(s=>s.page==='workbench'?s.activeTabId:null);
  const token=useTokens(s=>tab?s[tab]:undefined);
  const [list,setList]=useState<(PanelSuggestions & {token:string})>();
  const [version,refresh]=React.useReducer(n=>n+1,0);
  const callbacks=useRef({open,expire,token});
  callbacks.current={open,expire,token};
  const drafts=useRef(new Set<string>());
  const release=(id:string)=>{
    if(drafts.current.delete(id))void getApi().plugins.releaseConversation(id).catch(()=>{
      useAppStore.getState().pushToast({level:'warning',title:'未能释放快照，请关闭原面板。'});
    });
  };
  function receive(draft:PanelAiDraft){
    drafts.current.add(draft.id);
    callbacks.current.open(draft);
  }
  useEffect(()=>{
    if(!isElectronAvailable())return;
    const off=getApi().plugins.onPanelAi(event=>{
      if('draft' in event)receive(event.draft);
      if('expired' in event && drafts.current.delete(event.expired))callbacks.current.expire(event.expired);
      if('refresh' in event && callbacks.current.token===event.refresh)refresh();
    });
    return ()=>{off();for(const id of drafts.current)release(id);};
  },[]);
  useEffect(()=>{
    setList(undefined);
    if(!panelOpen || !token)return;
    let active=true;
    void getApi().plugins.panelSuggestions(token).then(value=>{
      if(active && value)setList({...value,token});
    }).catch(()=>{if(active)setList(undefined);});
    return ()=>{active=false;};
  },[panelOpen,token,version]);

  async function select(id:string){
    if(!token || !list || token!==list.token)return;
    try{
      const draft=await getApi().plugins.selectSuggestion(token,list.generation,id);
      const state=useAppStore.getState();
      if(!state.agentPanelOpen || !state.activeTabId || useTokens.getState()[state.activeTabId]!==token){
        await getApi().plugins.releaseConversation(draft.id);
        return;
      }
      receive(draft);
    }catch{
      refresh();
      useAppStore.getState().pushToast({level:'warning',title:'推荐问题或授权已变化，请重新选择。'});
    }
  }

  const suggestions=list && list.token===token && <div className="cbai-start cbai-suggestions">
    <h1>{list.name} · 推荐问题</h1>
    <div className="cbai-prompts">
      {list.items.map(item=><button key={item.id} onClick={()=>void select(item.id)}>
        <MessagesSquare aria-hidden="true"/>{item.label}<CornerDownLeft aria-hidden="true"/>
      </button>)}
    </div>
  </div>;
  return {suggestions,release};
}

export function panelMode(panel:PanelAiDraft){
  return panel.mode==='ask'?'Ask · 仅快照与对话':'Agent · 仅本插件计算工具';
}

export function PanelReview({panel}:{panel:PanelAiDraft}){
  return <>
    <h3>插件来源</h3>
    <p>{panel.name} · {panel.toolId}{panel.viewId && ' / '+panel.viewId}</p>
    <p>{panelMode(panel)} · 无数据库权限</p>
    {panel.actions?.map(action=><p key={action.id}>{action.label} · <code>{action.id}</code></p>)}
    <p className="cbai-muted">模型会收到下方快照和对话内容。{panel.mode==='agent' && '模型可将输入交给本插件计算并接收结果。'}
      请核对其中是否有敏感信息。</p>
    <h3>面板快照</h3>
    <pre dir="ltr">{panel.context}</pre>
  </>;
}

export function PanelSummary({thread,preview}:{thread:Conversation;preview:()=>void}){
  const panel=thread.panel!;
  const complete=thread.messages.filter((m,i,all)=>m.role==='assistant' && !m.error && !m.streaming &&
    m.content.trim() && all[i-1]?.role==='user');
  function download(){
    const lines=complete.map(reply=>{
      const question=thread.messages[thread.messages.indexOf(reply)-1];
      return '我\n'+question.content+'\n\nConnBase AI\n'+reply.content;
    });
    const text=[panel.title,panel.name,...lines].join('\n\n');
    const url=URL.createObjectURL(new Blob([text],{type:'text/plain;charset=utf-8'}));
    const link=document.createElement('a');
    link.download='ConnBase-AI-'+thread.id+'.txt';
    link.href=url;
    link.click();
    window.setTimeout(()=>URL.revokeObjectURL(url),30000);
  }
  return <div className="cbai-panel-summary">
    <div><strong>{panel.name}</strong><p className="cbai-muted">{panelMode(panel)} · 无数据库权限</p></div>
    <Button size="sm" variant="ghost" onClick={preview}>查看快照</Button>
    {!!complete.length && <Button size="sm" variant="ghost" onClick={download}
      title="仅导出已完成的问答，回复可能包含快照中的数据">导出问答</Button>}
  </div>;
}

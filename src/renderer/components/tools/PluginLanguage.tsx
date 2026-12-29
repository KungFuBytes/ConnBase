import {useState} from 'react';
import {Languages} from 'lucide-react';
import {defaultPluginLocale} from '../../../shared/plugins/localization';
import {Select} from '../../design-system';
import {useAppStore} from '../../store/useAppStore';

export function PluginLanguage(){
  const locale=useAppStore(s=>s.settings.pluginLocale??defaultPluginLocale);
  const tools=useAppStore(s=>s.toolManifests);
  const [saving,setSaving]=useState(false);
  const choices=new Set([defaultPluginLocale,'en',locale,...tools.flatMap(tool=>Object.keys(tool.localizations??{}))]);
  async function change(value:string){
    if(saving || value===locale)return;
    setSaving(true);
    try{await useAppStore.getState().setPluginLocale(value);}
    catch{useAppStore.getState().pushToast({level:'error',title:'未能保存插件语言，请检查工作台设置。'});}
    finally{setSaving(false);}
  }
  return <label className="cb-row text-xs text-[var(--cb-secondary)]" title="插件语言。未提供翻译的文字沿用作者原文。">
    <Languages size={15} aria-hidden="true"/>插件语言
    <Select aria-label="插件语言" size="sm" style={{width:'auto',maxWidth:155}} disabled={saving}
      value={locale} onChange={e=>void change(e.target.value)}>
      {[...choices].map(key=><option key={key} value={key}>{key==='zh-CN'?'简体中文':key==='en'?'English':key}</option>)}
    </Select>
  </label>;
}

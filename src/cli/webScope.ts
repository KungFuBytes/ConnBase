import type {SyncCatalog,SyncScope} from '../shared/types/sync';

export function scopeEditor(host:HTMLElement,catalog:SyncCatalog,scope:SyncScope,changed:()=>void){
  const toggle=(parent:HTMLElement,title:string,value:boolean,change:(b:boolean)=>void,disabled=false)=>{
    const label=document.createElement('label');
    const input=document.createElement('input');
    input.type='checkbox';input.checked=value;input.disabled=disabled;
    input.onchange=()=>{change(input.checked);changed();};
    label.append(input,' '+title);
    parent.append(label);
    return input;
  };
  host.replaceChildren();
  type Group='connections'|'profiles'|'snippets'|'settings'|'models';
  type Credential='connectionSecrets'|'profileSecrets'|'modelSecrets';
  type Row={id:string;label:string;login?:string};
  function group(key:Group,title:string,items:Row[],secret?:Credential){
    if(!items.length)return;
    const box=document.createElement('details'),summary=document.createElement('summary');
    box.append(summary);
    const active=(id:string)=>{
      const selection:'all'|string[]=scope[key];
      return selection==='all'||selection.includes(id);
    };
    const all=toggle(box,'全部（含后续新增）',scope[key]==='all',checked=>{
      scope[key]=checked?'all':[];
      if(secret&&!checked)scope[secret]=[];
      refresh();
    });
    const rows=items.map(item=>{
      const included=toggle(box,item.label,active(item.id),checked=>{
        const ids=items.filter(i=>i===item?checked:active(i.id)).map(i=>i.id);
        Object.assign(scope,{[key]:ids});
        if(!checked&&secret)scope[secret]=scope[secret].filter(id=>id!==item.id);
        refresh();
      });
      if(!secret||!item.login)return {item,included};
      const login=toggle(box,'包含'+item.login,scope[secret].includes(item.id),checked=>{
        scope[secret]=checked?[...scope[secret],item.id]:scope[secret].filter(id=>id!==item.id);
      },!included.checked);
      login.parentElement!.className='ws-credential';
      return {item,included,login};
    });
    function refresh(){
      const count=items.filter(i=>active(i.id)).length;
      summary.textContent=title+' · '+count+' / '+items.length;
      all.checked=scope[key]==='all';
      all.indeterminate=!all.checked&&count>0;
      for(const {item,included,login} of rows){
        included.checked=active(item.id);
        if(login&&secret){
          login.disabled=!included.checked;
          login.checked=scope[secret].includes(item.id);
        }
      }
    }
    refresh();host.append(box);
  }
  group('connections','连接',catalog.connections.map(c=>({id:c.id,
    label:c.name+' · '+c.type+' · '+c.env+(c.host?' · '+c.host+':'+c.port:'')+(c.route==='unbound'?' · 路由未绑定':''),
    login:c.login})),'connectionSecrets');
  if(catalog.connections.length)toggle(host,'包含对象收藏',scope.pins,v=>{scope.pins=v;});
  group('profiles','网络配置',catalog.profiles.map(p=>({id:p.id,label:p.name+' · '+p.host+':'+p.port,login:p.login})),'profileSecrets');
  group('snippets','SQL 收藏',catalog.snippets.map(s=>({id:s.id,label:s.title})));
  group('models','模型配置',catalog.models.map(m=>({id:m.id,label:m.name+' · '+m.model,login:m.hasKey?' API Key':undefined})),'modelSecrets');
  const labels={theme:'主题',sidebarWidth:'侧栏宽度',fontSize:'字号',defaultPageSize:'每页行数',pluginLocale:'插件语言'};
  group('settings','偏好设置',catalog.settings.map(id=>({id,label:labels[id]})));
  if(catalog.services.length){
    const details=document.createElement('details'),summary=document.createElement('summary');
    summary.textContent='同步服务凭据 · 需单独授权';
    details.append(summary);
    for(const d of catalog.services){
      toggle(details,d.name+' · '+d.detail+(d.blocked?' · '+d.blocked:''),scope.serviceSecrets.includes(d.id),
        v=>{scope.serviceSecrets=v?[...scope.serviceSecrets,d.id]:scope.serviceSecrets.filter(id=>id!==d.id);},!!d.blocked);
    }
    host.append(details);
  }
  if(catalog.panels.length){
    const hint=document.createElement('small');
    hint.textContent='已跳过 '+catalog.panels.length+' 项插件数据，Web 工作台不运行桌面插件。';
    host.append(hint);
  }
}

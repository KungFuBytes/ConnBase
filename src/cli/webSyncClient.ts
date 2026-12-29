import type {SyncCatalog,SyncScope,SyncInterval,SyncRequest,SyncPreview,SyncScheduleStatus,DavProfile} from '../shared/types/sync';
import type {scopeEditor} from './webScope';

type State={
  targets:string[];sources:string[];accounts:DavProfile[];catalog:SyncCatalog;settings:{theme:string;defaultPageSize:number};
  intervals:SyncInterval[];schedule:SyncScheduleStatus|null;blocked:boolean;send:SyncScope;receive:SyncScope;
};
type Sql={id:string;updatedAt:string;title:string;content:string};
type Post=(url:string,key:string,body?:object,signal?:AbortSignal)=>Promise<Response>;

// Served as JavaScript by web.ts. Use DOM text nodes for all local and remote data.
export function webSyncClient(post:Post,expired:()=>void,preferences:(color:string,size:number)=>void,editor:typeof scopeEditor){
  const el=<T extends HTMLElement=HTMLElement>(id:string)=>document.getElementById('ws-'+id) as T;
  const input=(id:string)=>el<HTMLInputElement>(id);
  const select=(id:string)=>el<HTMLSelectElement>(id);
  const dialog=document.getElementById('ws') as HTMLDialogElement,open=document.getElementById('workspace')!;
  const url=select('url'),account=select('account'),interval=select('interval'),sql=select('sql');
  const apply=el<HTMLButtonElement>('apply'),preview=el<HTMLButtonElement>('preview'),agree=input('agree');
  const modes=['content','send','receive'] as const;
  let mode:typeof modes[number]='content';
  let key='',generation=0,busy=false,loading:AbortController|undefined;
  let state:State|undefined,scope:SyncScope,review:SyncPreview|undefined,anchor='',editing:Sql|undefined;
  const tell=(message='',error=false)=>{
    el('message').textContent=message;
    el('message').dataset.error=String(error);
  };
  async function call<T>(name:string,args:object={}):Promise<T>{
    const session=key,version=generation;
    if(!session)throw Error();
    const response=await post('/sync',session,{name,args},loading?.signal);
    const body=await response.json().catch(()=>({}));
    if(!key||generation!==version||key!==session)throw Error();
    if(response.status===401){expired();throw Error();}
    if(!response.ok)throw Error(body.message||'服务暂时不可用，请稍后再试。');
    return body;
  }
  function locked(value:boolean){
    busy=value;
    el('body').inert=value;
    for(const id of [...modes,'preview','apply'])el<HTMLButtonElement>(id).disabled=value;
    if(!value)apply.disabled=!el('sensitive').hidden&&!agree.checked;
    el('reset').hidden=mode==='content'||(!value&&!review&&!anchor);
  }
  async function action(fn:()=>Promise<void>,message='处理中…'){
    if(busy||!key)return;
    const version=generation;
    loading=new AbortController();
    locked(true);tell(message);
    try{await fn();}
    catch(e){
      if(version===generation)tell(e instanceof Error&&e.message&&e.name!=='TypeError'?e.message:'操作失败，请核对连接后重试。',true);
    }finally{if(version===generation){loading=undefined;locked(false);}}
  }
  function cancel(){
    if(key&&(busy||review||anchor))void post('/sync',key,{name:'cancel',args:{}}).catch(()=>{});
    generation++;
    loading?.abort();loading=undefined;
    locked(false);
  }
  function clearReview(){
    review=undefined;agree.checked=false;
    el('review').hidden=true;el('summary').replaceChildren();apply.hidden=true;
    el('reset').hidden=!anchor;
    el('sensitive').hidden=true;
    preview.hidden=mode==='content';
    preview.dataset.variant='primary';
    preview.textContent=anchor?'重新预览':mode==='send'?'预览上传':'读取并预览';
  }
  function drawScope(){
    anchor='';clearReview();
    el('scope').replaceChildren();
    if(!state||mode==='content')return;
    scope=structuredClone(state[mode]);
    el('range').textContent=mode==='send'?'选择上传内容':'选择恢复内容';
    if(mode==='send')editor(el('scope'),state.catalog,scope,changed);
    else el('scope').textContent='读取远端文件后，可以逐项选择。登录凭据默认不恢复。';
  }
  function changed(){
    clearReview();
    tell('范围已变更，请重新预览。');
  }
  function manual(){
    const saved=!!account.value;
    el('manual').hidden=saved;
    el('remember').textContent=saved?'移除已保存账号':'加密保存 WebDAV 账号';
    input('user').value=input('secret').value='';
  }
  function accounts(preferred=''){
    const choices=state!.accounts.filter(a=>a.url===url.value);
    account.replaceChildren(new Option('手动输入',''),...choices.map((a,i)=>new Option(a.account+' · '+(i+1),a.id)));
    account.value=choices.some(a=>a.id===preferred)?preferred:'';
    el('accounts').hidden=!choices.length;
    manual();
  }
  function secrets(){
    for(const id of ['user','secret','password','repeat'])input(id).value='';
    interval.value='';
    el('recurring').hidden=true;
  }
  function edit(item?:Sql){
    editing=item;
    input('title').value=item?.title??'';
    input('text').value=item?.content??'';
    sql.value=item?.id??'';
    el('delete').hidden=!item;
  }
  function schedule(job:State['schedule']){
    el('schedule').hidden=!job;
    if(!job){el('clock').textContent='';return;}
    const paused=job.paused&&({remote:'远端已变化',credentials:'账号需要更新',scope:'同步范围已变化',
      verify:'写入未确认',restored:'已恢复备份',snapshot:'快照不可用'})[job.paused];
    const blocked=state?.blocked||!!paused;
    el('check').hidden=blocked;
    el('clock').textContent=job.location+' · 每 '+job.minutes+' 分钟 · 上次上传 '+new Date(job.lastUpload).toLocaleString()+
      (blocked?' · 已暂停，'+(paused||'地址已撤权'):' · '+(job.retry?'重试时间 ':'下次检查 ')+new Date(job.nextCheck).toLocaleTimeString());
  }
  function switchMode(value:typeof mode){
    mode=value;
    for(const id of modes)el(id).setAttribute('aria-pressed',String(mode===id));
    el('transfer').hidden=mode==='content';
    el('local').hidden=mode!=='content';
    el('upload').hidden=mode!=='send';
    el('body').scrollTop=0;
    input('repeat').value='';
    drawScope();tell();
  }
  async function reload(selected=account.value){
    const data=await call<State>('state');
    state=data;
    const oldUrl=url.value,minutes=interval.value;
    url.replaceChildren(...data.targets.map(t=>new Option(t,t)));
    if(data.targets.includes(oldUrl))url.value=oldUrl;
    accounts(selected);
    interval.replaceChildren(new Option('仅本次',''),...data.intervals.map(n=>new Option('每 '+n+' 分钟',String(n))));
    interval.value=minutes;
    select('theme').value=data.settings.theme;
    input('limit').value=String(Math.min(data.settings.defaultPageSize,200));
    preferences(data.settings.theme,data.settings.defaultPageSize);
    el('source').hidden=!data.sources.length;
    select('alias').replaceChildren(...data.sources.map(id=>new Option(id,id)));
    const rows=data.catalog.connections.map(c=>{
      const li=document.createElement('li');li.textContent=c.name+' · '+c.type+(c.host?' · '+c.host+':'+c.port:'');return li;
    });
    el('entries').replaceChildren(...rows);
    sql.replaceChildren(new Option('新建 SQL',''),...data.catalog.snippets.map(s=>new Option(s.title,s.id)));
    if(editing&&data.catalog.snippets.some(s=>s.id===editing!.id))sql.value=editing.id;
    schedule(data.schedule);
    drawScope();
  }
  const destination=()=>account.value?
    {kind:'savedDav' as const,url:url.value,profileId:account.value}:
    {kind:'webdav' as const,url:url.value,username:input('user').value,secret:input('secret').value};
  function request():SyncRequest{
    const target=destination(),password=input('password').value;
    if(target.kind==='webdav'&&(!target.username.trim()||!target.secret))throw Error('请填写 WebDAV 用户名和应用密码。');
    if(Array.from(password).length<10||Array.from(password).length>128)throw Error('同步口令需为 10 至 128 个字符。');
    if(mode==='send'&&password!==input('repeat').value)throw Error('两次输入的同步口令不一致。');
    return {direction:mode==='send'?'send':'receive',destination:target,password,scope,
      scheduleMinutes:mode==='send'&&interval.value?Number(interval.value) as SyncInterval:undefined};
  }
  function describe(p:SyncPreview){
    const counts=p.counts;
    const info=[p.location,new Date(p.createdAt).toLocaleString(),
      '连接 '+counts.connections+' · 网络 '+counts.profiles+' · SQL '+counts.snippets+' · 模型 '+counts.models+
      ' · 对象收藏 '+counts.pins+' · 偏好 '+Object.keys(p.settings).length,
      ...p.items.map(c=>[c.name,c.env,c.type,c.host,c.route?.join(' → ')].filter(Boolean).join(' · ')),
      ...p.profiles.map(r=>r.name+' · '+r.host+':'+r.port),...p.titles,...p.models.map(m=>m.name+' · '+m.model),
      ...counts.conflicts.map(c=>'同名另存 · '+c.name+' → '+c.copy)];
    if(counts.skipped)info.push('跳过相同条目 '+counts.skipped);
    if(p.detached)info.push('未绑定连接的 SQL '+p.detached);
    if(p.unbound)info.push('未绑定网络路由的连接 '+p.unbound);
    if(p.destinationCounts){
      const d=p.destinationCounts;
      info.push('将替换远端快照，未包含的条目不会保留。','远端原有连接 '+d.connections+' · SQL '+d.snippets+
        ' · 网络 '+d.profiles+' · 模型 '+d.models+' · 对象收藏 '+d.pins);
    }
    if(p.partial)info.push('仅恢复所选内容，不能凭此覆盖原备份。');
    if(p.scheduleEffect)info.push(({replace:'替换原定时任务',remove:'移除原定时任务',pause:'暂停当前定时任务'})[p.scheduleEffect]);
    if(p.availableLogins)info.push('已选凭据 '+p.logins.length+' / '+p.availableLogins);
    if(p.logins.length)info.push(...p.logins);
    if(p.hostKeys.length)info.push('主机指纹',...p.hostKeys);
    const sensitive=p.logins.length>0||mode==='receive'&&p.hostKeys.length>0;
    el('sensitive').hidden=!sensitive;agree.checked=false;
    el('summary').textContent=info.join('\n');
    el('review').hidden=false;
    apply.hidden=p.selectionRequired;
    apply.textContent=mode==='send'?'确认上传':'确认恢复';
    preview.hidden=true;
    el('reset').hidden=false;
    tell(p.selectionRequired?'请选择要恢复的条目，再重新预览。':'请在 3 分钟内确认。');
    el('summary').scrollIntoView({block:'nearest'});
  }
  preview.onclick=()=>void action(async()=>{
    const req=request();
    const data=await call<SyncPreview>('preview',{request:req,id:anchor||undefined});
    review=data;
    if(data.catalog){
      anchor=data.id;
      editor(el('scope'),data.catalog,scope,changed);
    }
    describe(data);
  },'正在核对快照…');
  agree.onchange=()=>{apply.disabled=!agree.checked;};
  apply.onclick=()=>void action(async()=>{
    if(!review)return;
    const req=request(),id=review.id,approve=agree.checked;
    anchor='';clearReview();
    await call('apply',{request:req,id,approve});
    secrets();edit();
    await reload();
    switchMode('content');
    tell(req.direction==='send'?'上传完成，已读回核对。':'恢复完成，查表权限保持不变。');
  },'正在同步…');
  const reset=()=>{
    if(busy||anchor||review)cancel();
    drawScope();tell();
  };
  el('reset').onclick=()=>{reset();tell('已取消。若上传已开始，请核对远端文件。');};
  el('fields').addEventListener('input',()=>{if(anchor||review)reset();});
  url.onchange=()=>{reset();accounts();secrets();};
  account.onchange=()=>{reset();manual();};
  interval.onchange=()=>{el('recurring').hidden=!interval.value;};
  el('remember').onclick=()=>void action(async()=>{
    if(account.value){
      if(!confirm('移除已保存账号？使用此账号的定时上传也会停止。')){tell();return;}
      await call('forgetDav',{id:account.value});await reload('');tell('已移除账号。');
    }else{
      const saved=await call<DavProfile>('saveDav',{destination:destination()});
      await reload(saved.id);tell('WebDAV 账号已加密保存。');
    }
  });
  el('prefs').onclick=()=>void action(async()=>{
    const defaultPageSize=Number(input('limit').value);
    if(!Number.isInteger(defaultPageSize)||defaultPageSize<1||defaultPageSize>200)throw Error('每页可显示 1 至 200 行。');
    await call('settings',{theme:select('theme').value,defaultPageSize});
    await reload();tell('已保存浏览偏好。');
  });
  el('seed').onclick=()=>void action(async()=>{
    await call('seed',{id:select('alias').value});
    await reload();tell('连接信息已导入。');
  });
  const dirty=()=>input('title').value!==(editing?.title??'')||input('text').value!==(editing?.content??'');
  const discard=()=>!dirty()||confirm('当前 SQL 尚未保存，放弃改动？');
  sql.onchange=()=>void action(async()=>{
    if(!discard()){sql.value=editing?.id??'';tell();return;}
    const id=sql.value;
    edit();
    if(id)edit(await call<Sql>('sql',{id}));
    tell();
  });
  el('save').onclick=()=>void action(async()=>{
    const result=await call<{id:string}>('saveSql',{id:editing?.id??'',updatedAt:editing?.updatedAt??'',
      title:input('title').value,content:input('text').value});
    await reload();edit(await call<Sql>('sql',{id:result.id}));tell('已保存 SQL。');
  });
  el('delete').onclick=()=>void action(async()=>{
    if(!editing||!confirm('从工作台删除当前 SQL 收藏？')){tell();return;}
    await call('deleteSql',{id:editing.id,updatedAt:editing.updatedAt});
    edit();await reload();tell('已删除 SQL。');
  });
  el('stop').onclick=()=>void action(async()=>{
    if(!confirm('停止当前定时上传并移除任务？')){tell();return;}
    await call('stop',{id:state?.schedule?.id});await reload();tell('已停止定时上传。');
  });
  async function check(force:boolean){
    const result=await call<{result:string;schedule:State['schedule']}>(force?'check':'tick',force?{id:state?.schedule?.id}:{});
    if(state)state.schedule=result.schedule;
    schedule(result.schedule);
    if(force)tell(({uploaded:'已上传并核验。',unchanged:'内容未变化。',paused:'定时任务已暂停。',retry:'暂时无法访问，稍后自动重试。'} as Record<string,string>)[result.result]||'等待当前操作完成。');
  }
  el('check').onclick=()=>void action(()=>check(true),'正在检查…');
  for(const id of modes)el(id).onclick=()=>{
    if(mode===id||!state)return;
    if(mode==='content'&&dirty()){
      if(!discard())return;
      edit(editing);
    }
    if(anchor||review)cancel();
    secrets();switchMode(id);
  };
  function clear(){
    cancel();secrets();edit();anchor='';clearReview();
    for(const id of ['account','url','sql','entries','scope','alias','interval','clock'])el(id).replaceChildren();
    el('body').hidden=true;
    el('schedule').hidden=true;
    input('limit').value='';select('theme').value='light';tell();
  }
  function close(){
    if(dialog.open){
      if(key&&!discard())return;
      dialog.close();
    }
    clear();
  }
  el('close').onclick=close;
  dialog.oncancel=e=>{e.preventDefault();close();};
  open.onclick=()=>{
    if(!key||dialog.open)return;
    cancel();state=undefined;
    switchMode('content');el('body').hidden=true;
    dialog.showModal();
    void action(async()=>{await reload();el('body').hidden=false;tell();},'正在读取工作台…');
  };
  return {
    start(session:string){
      key=session;open.hidden=false;
      const version=generation;
      void call<State>('state').then(data=>{
        if(version===generation){state=data;preferences(data.settings.theme,data.settings.defaultPageSize);}
      }).catch(()=>{});
    },
    tick(){
      if(!key||busy||anchor||review||state?.blocked)return;
      void check(false).catch(()=>{});
    },
    end(){
      key='';open.hidden=true;state=undefined;
      close();preferences('',50);
    },
  };
}

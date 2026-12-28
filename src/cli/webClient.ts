// This function is served as a standalone script. No dynamic HTML, remote assets or browser storage.
export function webClient() {
  type Table = {id:string;rows:boolean};
  type Entry = {id:string;driver:string;tables:Table[]};
  const el=<T extends HTMLElement=HTMLElement>(id:string)=>document.getElementById(id) as T;
  const login=el<HTMLFormElement>('login'), password=el<HTMLInputElement>('key');
  const db=el<HTMLSelectElement>('db'), table=el<HTMLSelectElement>('table');
  const status=el('status'), browser=el('browser'), grid=el('grid');
  const previous=el<HTMLButtonElement>('previous'), next=el<HTMLButtonElement>('next');
  const schema=el<HTMLButtonElement>('schema'), rows=el<HTMLButtonElement>('rows');
  let token='',entries:Entry[]=[],page=1,revision=0,mode='schema',idle=0;
  let active: AbortController | undefined;
  const theme=window.matchMedia('(prefers-color-scheme: dark)');
  const paint=()=>document.documentElement.dataset.cbTheme=theme.matches?'dark':'light';
  paint();
  theme.addEventListener('change',paint);
  function end() {
    active?.abort();
    revision++; entries=[]; token=''; password.value='';
    db.replaceChildren(); table.replaceChildren(); grid.replaceChildren();
    login.hidden=false; browser.hidden=true; el('logout').hidden=true;
    status.textContent=''; password.focus(); clearTimeout(idle);
  }
  function activity() {
    clearTimeout(idle);
    if (token) idle=window.setTimeout(end,600000);
  }
  for (const event of ['keydown','pointerdown']) document.addEventListener(event,activity);
  window.addEventListener('pagehide',end);
  async function call(name:string,args:object) {
    active?.abort();
    active=new AbortController();
    const result=await fetch('/read',{method:'POST',cache:'no-store',credentials:'omit',redirect:'error',
      signal:active.signal,
      headers:{'Content-Type':'application/json','Authorization':'Bearer '+token},
      body:JSON.stringify({name,args})});
    if (!result.ok) throw Error();
    return result.json();
  }
  function render(headers:string[],data:unknown[][]) {
    const sheet=document.createElement('table');
    const row=sheet.createTHead().insertRow();
    for (const header of headers) {
      const th=document.createElement('th');
      th.textContent=header;
      row.append(th);
    }
    const body=sheet.createTBody();
    for (const values of data) {
      const tr=body.insertRow();
      for (const value of values) {
        const cell=tr.insertCell();
        cell.textContent=value===null?'NULL':typeof value==='object'?JSON.stringify(value):String(value);
        if (value===null) cell.className='null';
      }
    }
    grid.replaceChildren(sheet);
    grid.scrollTop=0;grid.scrollLeft=0;
  }
  async function show(view:string,n=1) {
    const request=++revision;
    const t=entries[db.selectedIndex].tables[table.selectedIndex];
    const args={connection:db.value,table:t.id};
    mode=view; page=n;
    const data=view==='rows';
    rows.disabled=!t.rows;
    rows.setAttribute('aria-pressed',String(data));
    schema.setAttribute('aria-pressed',String(!data));
    grid.replaceChildren();
    el('pager').hidden=!data;
    previous.disabled=true; next.disabled=true;
    status.textContent='读取中…';
    try {
      if (!data) {
        const res=await call('describe_table',args);
        if (request!==revision) return;
        render(['字段','类型','主键','允许空值'],res.columns.map((c:{name:string;type:string;primaryKey:boolean;nullable:boolean})=>
          [c.name,c.type,c.primaryKey?'是':'—',c.nullable?'是':'否']));
        status.textContent=res.columns.length+' 个字段'+(t.rows?'':' · 仅获准查看结构');
      } else {
        const res=await call('read_rows',{...args,limit:50,page:n});
        if (request!==revision) return;
        render(res.columns,res.rows.map((r:Record<string,unknown>)=>res.columns.map((name:string)=>r[name])));
        previous.disabled=n===1; next.disabled=res.rows.length<50||n>=100000;
        status.textContent='第 '+n+' 页 · '+res.rows.length+' 行';
      }
    } catch {
      if (request===revision) {
        status.textContent='读取失败，请检查授权、连接或表结构。';
        previous.disabled=n===1;
      }
    }
  }
  function selectDatabase() {
    table.replaceChildren(...entries[db.selectedIndex].tables.map(t=>new Option(t.id,t.id)));
    void show('schema');
  }
  login.onsubmit=async e=>{
    e.preventDefault();
    const request=++revision;
    token=password.value;
    password.value='';
    status.textContent='正在验证…';
    try {
      const list=await call('list_connections',{});
      if (revision!==request) return;
      entries=list; activity();
      db.replaceChildren(...entries.map(e=>new Option(e.id+' · '+e.driver,e.id)));
      login.hidden=true; browser.hidden=false; el('logout').hidden=false;
      selectDatabase(); db.focus();
    } catch {
      if (revision===request) {end();status.textContent='登录失败，请检查访问令牌或服务状态。';}
    }
  };
  db.onchange=selectDatabase;
  table.onchange=()=>void show('schema');
  previous.onclick=()=>void show('rows',page-1);
  next.onclick=()=>void show('rows',page+1);
  schema.onclick=()=>void show('schema');
  rows.onclick=()=>void show('rows');
  el('reload').onclick=()=>void show(mode,page);
  el('logout').onclick=end;
  end();
}

export const html=`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>ConnBase · 只读工作台</title><link rel="stylesheet" href="/app.css"><script defer src="/app.js"></script>
</head><body>
<header class="cbui-row"><strong>ConnBase</strong><span>只读工作台</span><button hidden class="cbui-button" id="logout">退出</button></header>
<main><form id="login" class="cbui-stack" autocomplete="off">
<label class="cbui-label" for="key">访问令牌</label>
<input id="key" class="cbui-input" required autocomplete="off" type="password" maxlength="256">
<button class="cbui-button" data-variant="primary">查看已授权的表</button>
</form>
<section id="browser" hidden class="cbui-stack">
<div class="cbui-row">
<label class="cbui-label">连接 <select class="cbui-input" id="db"></select></label>
<label class="cbui-label">表 <select class="cbui-input" id="table"></select></label>
<button class="cbui-button" id="schema">结构</button>
<button class="cbui-button" id="rows">数据</button>
<button class="cbui-button" id="reload">刷新</button>
</div>
<div id="grid" tabindex="0" role="region" aria-label="查询结果"></div>
<div class="cbui-row" id="pager" hidden><button class="cbui-button" id="previous">上一页</button><button class="cbui-button" id="next">下一页</button></div>
</section>
<p role="status" id="status"></p></main></body></html>`;

export const style=`
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;background:var(--cb-canvas);color:var(--cb-text);font:var(--cb-font-body)/1.5 var(--cb-font)}
header{height:var(--cb-header-height);background:var(--cb-panel);padding:0 18px;border-bottom:1px solid var(--cb-border)}
strong{font-size:var(--cb-font-title);letter-spacing:-.5px}
header span,#status,.null{color:var(--cb-muted)}
#logout{margin-left:auto}
main{padding:16px;max-width:1480px;margin:auto}
#login{max-width:360px;margin:15vh auto 20px}
#login:not([hidden])~p{text-align:center}
select.cbui-input{width:auto;max-width:min(250px,67vw)}
button[aria-pressed=true]{border-color:var(--cb-accent);color:var(--cb-accent);background:var(--cb-active)}
#grid{min-height:110px;max-height:calc(100dvh - 245px);overflow:auto;background:var(--cb-panel);border:1px solid var(--cb-border);border-radius:var(--cb-radius-md)}
#grid:focus-visible{outline:2px solid var(--cb-focus)}
table{width:100%;border-spacing:0;text-align:left}
th,td{min-width:110px;max-width:440px;white-space:pre-wrap;overflow-wrap:anywhere;padding:7px 12px;border-bottom:1px solid var(--cb-border)}
th{background:var(--cb-surface);position:sticky;top:0;font-weight:600}
td{font:var(--cb-font-sm)/1.55 var(--cb-mono)}
tr:hover td{background:var(--cb-hover)}
.null{font-style:italic}
`;

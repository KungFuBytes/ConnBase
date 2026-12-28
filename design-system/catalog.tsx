import './connbase.css';
import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ArrowRight, Check, CheckCircle2, Code2, Copy, Database, FileCode2, Layers3, ListTree, Moon, MousePointer2,
  PanelTop, Palette, Plug, Sun, Table2, Type, TriangleAlert, Info, ShieldCheck, CircleX, Plus, Trash2,
} from 'lucide-react';
import { ConnBaseLogo } from '../src/renderer/components/common/DbIcon';
import { Alert, Button, Dialog, DialogBody, DialogFooter, Field, Input, Select } from '../src/renderer/design-system';
import './catalog.css';

const navigation = [
  ['overview', '组件概览', Layers3],
  ['colors', '主题色彩', Palette],
  ['type', '字体与尺寸', Type],
  ['controls', '表单与操作', MousePointer2],
  ['feedback', '状态与反馈', PanelTop],
  ['data', '数据视图', Table2],
  ['plugins', '插件接入', Plug],
] as const;

const palette = [
  ['primary', '主操作'], ['accent', '强调文字'], ['info', '信息'], ['success', '成功'],
  ['warning', '警告'], ['danger', '错误'], ['canvas', '画布'], ['panel', '面板'],
  ['border', '分隔线'], ['muted', '辅助文字'], ['secondary', '次要文字'], ['text', '正文'],
] as const;

function ConnectionExample() {
  const [host, setHost] = useState('localhost');
  const [name, setName] = useState('开发环境');
  const [driver, setDriver] = useState('MySQL');
  const [open, setOpen] = useState(false);
  const ports = { MySQL: 3306, PostgreSQL: 5432, Redis: 6379 };
  const valid = Boolean(host.trim() && name.trim());
  return <article className="sample form">
    <header><Database/>连接配置<span>Form</span></header>
    <div className="pad cbui-stack">
      <Field label="连接名称" error={!name.trim() ? '请输入连接名称' : undefined}>
        <Input value={name} onChange={e=>setName(e.target.value)} maxLength={72}/>
      </Field>
      <div className="pair">
        <Field label="连接器"><Select value={driver} onChange={e=>setDriver(e.target.value)}>
          {Object.keys(ports).map(engine=><option key={engine}>{engine}</option>)}
        </Select></Field>
        <Field label="默认端口"><Input readOnly mono value={ports[driver as keyof typeof ports]}/></Field>
      </div>
      <Field label="主机地址" error={!host.trim() ? '请输入主机地址' : undefined}>
        <Input mono value={host} onChange={e=>setHost(e.target.value)} maxLength={128}/>
      </Field>
      <div className="actions cbui-row">
        <Button variant="ghost" onClick={()=>{setDriver('MySQL');setHost('localhost');setName('开发环境');}}>重置</Button>
        <Button variant="primary" disabled={!valid} onClick={()=>setOpen(true)}>预览配置<ArrowRight/></Button>
      </div>
    </div>
    <Dialog title="连接配置预览" description="此示例仅供查看，不会保存或连接数据库。" open={open} onClose={()=>setOpen(false)} icon={<Database/>}>
      <DialogBody><div className="cbui-stack"><strong>{name}</strong>
        <pre className="cbui-code">{driver} · {host}:{ports[driver as keyof typeof ports]}</pre>
      </div></DialogBody>
      <DialogFooter><Button variant="primary" onClick={()=>setOpen(false)}>完成</Button></DialogFooter>
    </Dialog>
  </article>;
}

const rows = [
  ['1024', 'orders', '已同步', 'success', '248'],
  ['1025', 'customers', '处理中', 'info', '76'],
  ['1026', 'products', '待检查', 'warning', '32'],
  ['1027', 'payments', '已同步', 'success', '106'],
] as const;

function GridExample() {
  const [json, setJson] = useState(false);
  const [selected, choose] = useState(0);
  return <article className="sample grid-example">
    <header><Table2/>查询结果<span>Data grid</span></header>
    <div className="query cbui-code"><b>SELECT</b> id, name, status, total<br/><b>FROM</b> sync_tasks <b>LIMIT</b> 4<span>;</span></div>
    <div className="cbui-tabs">
      <button className="cbui-tab" aria-pressed={!json} onClick={()=>setJson(false)}><Table2/>表格</button>
      <button className="cbui-tab" aria-pressed={json} onClick={()=>setJson(true)}><Code2/>JSON</button>
    </div>
    {json ? <pre className="cbui-code result">{JSON.stringify(Object.fromEntries(['id','name','status','total']
      .map((key,i)=>[key,rows[selected][[0,1,2,4][i]]])),null,2)}</pre>
    : <div className="grid-clip"><table className="cbui-table" aria-label="同步任务示例">
      <thead><tr><th>id</th><th>name</th><th>status</th><th data-type="number">total</th></tr></thead>
      <tbody>{rows.map(([id,name,status,tone,total],i)=>
        <tr key={id} aria-selected={i===selected} onClick={()=>choose(i)}>
          <td><button aria-label={'选择 '+name} onClick={()=>choose(i)} className="grid-id">{id}</button></td>
          <td>{name}</td><td><span className="cbui-badge" data-tone={tone}>{status}</span></td>
          <td data-type="number">{total}</td>
        </tr>)}</tbody>
    </table></div>}
    <footer>共 4 行<span>已选中第 {selected+1} 行</span></footer>
  </article>;
}

function Actions() {
  const [state,setState] = useState('已就绪');
  const [confirm,setConfirm] = useState(false);
  function run() {
    setState('执行中');
    setTimeout(()=>setState('示例已执行'),900);
  }
  return <div className="sample pad cbui-stack">
    <div className="cbui-row">
      <Button variant="primary" onClick={run} busy={state==='执行中'}><Plus/>执行示例</Button>
      <Button onClick={()=>setState('已保存示例')}>保存</Button>
      <Button variant="ghost" onClick={()=>setState('已就绪')}>重置</Button>
      <Button variant="danger" onClick={()=>setConfirm(true)}><Trash2/>移除</Button>
      <Button disabled>不可用</Button>
      <span role="status" className="note">{state}</span>
    </div>
    <p>每个操作区保留一个主操作。执行期间显示进度并禁止重复提交。危险操作需要说明影响范围。</p>
    <Dialog open={confirm} onClose={()=>setConfirm(false)} title="移除这条示例？">
      <DialogBody>本次操作只改变手册中的示例状态。</DialogBody>
      <DialogFooter><Button onClick={()=>setConfirm(false)}>取消</Button>
        <Button variant="danger" onClick={()=>{setState('已移除示例');setConfirm(false);}}>确认移除</Button>
      </DialogFooter>
    </Dialog>
  </div>;
}

const snippet = `<body class="cbui-panel cbui-stack">
  <label class="cbui-label" for="value">输入文本</label>
  <textarea id="value" class="cbui-input cbui-code"></textarea>
  <button class="cbui-button" data-variant="primary">格式化</button>
</body>`;

function Handbook() {
  const [dark, setDark] = useState(false);
  const [active, setActive] = useState('overview');
  const [copied,setCopied] = useState('');
  const [resource,select] = useState('orders');
  const [colors,setColors] = useState<string[]>([]);
  useEffect(()=>{
    document.documentElement.dataset.cbTheme = dark?'dark':'light';
    const style = getComputedStyle(document.documentElement);
    setColors(palette.map(([token])=>style.getPropertyValue('--cb-'+token).trim().toUpperCase()));
  },[dark]);
  useEffect(()=>{
    const scroll = () => {
      const atBottom=window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2;
      setActive(atBottom ? 'plugins' : [...navigation].reverse()
        .find(([id])=>document.getElementById(id)!.getBoundingClientRect().top<160)?.[0] || 'overview');
    };
    scroll();
    window.addEventListener('scroll',scroll);
    return ()=>window.removeEventListener('scroll',scroll);
  },[]);
  useEffect(()=>{ if (!copied) return; const t=setTimeout(()=>setCopied(''),1900); return ()=>clearTimeout(t); },[copied]);
  async function copy(value:string) {
    try { await navigator.clipboard.writeText(value); setCopied(value); }
    catch { window.prompt('复制以下内容',value); }
  }
  return <>
    <div className="top">
      <div className="wordmark"><ConnBaseLogo size={28}/>ConnBase</div>
      <span className="divider"/><span className="guide-name">Design System</span>
      <div className="switch" role="group" aria-label="预览主题">
        <button aria-pressed={!dark} onClick={()=>setDark(false)}><Sun/>浅色</button>
        <button aria-pressed={dark} onClick={()=>setDark(true)}><Moon/>深色</button>
      </div>
    </div>
    <div className="layout">
      <aside><nav aria-label="组件手册">{navigation.map(([id,name,Icon],i)=>
        <div key={id}>{i===0&&<h3>设计基础</h3>}{i===3&&<h3>界面组件</h3>}{i===6&&<h3>开发指南</h3>}
          <a className="cbui-node" href={'#'+id} aria-current={active===id}><Icon/>{name}</a></div>)}
      </nav></aside>
      <main>
        <section id="overview">
          <h1>组件概览</h1>
          <p>切换主题、编辑连接配置，或选中一行查看 JSON。所有示例均在本地运行。</p>
          <div className="showcase"><ConnectionExample/><GridExample/></div>
        </section>
        <section id="colors">
          <h2>主题色彩</h2><p>点击色块复制 CSS 变量，颜色随当前主题变化。</p>
          <div className="swatches">{palette.map(([token,label],i)=>
            <button key={token} onClick={()=>copy('var(--cb-'+token+')')} title={'--cb-'+token}>
              <span style={{background:'var(--cb-'+token+')'}}/>
              <span>{label}{copied==='var(--cb-'+token+')'?<Check/>:<Copy/>}</span><code>{colors[i]}</code>
            </button>)}</div>
        </section>
        <section id="type">
          <h2>字体与尺寸</h2>
          <div className="sample pad type">
            <div><strong>工作台标题</strong><code>24 px</code></div>
            <div><b>章节标题</b><code>18 px</code></div>
            <div><span>表单和正文</span><code>13 px</code></div>
            <div><small>说明与表格</small><code>12 px</code></div>
            <div><span>间距</span><code>4 · 8 · 12 · 16 · 20 · 24 · 28 · 32 px</code></div>
            <div><span>控件高度</span><code>28 / 32 px</code></div>
          </div>
        </section>
        <section id="controls"><h2>表单与操作</h2><Actions/></section>
        <section id="feedback"><h2>状态与反馈</h2><div className="messages">
          <Alert tone="info"><Info/>当前连接只允许读取数据。</Alert>
          <Alert tone="success"><CheckCircle2/>连接测试成功。</Alert>
          <Alert tone="warning"><TriangleAlert/>生产环境，请先核对目标库。</Alert>
          <Alert tone="danger"><CircleX/>连接超时，请检查主机和端口。</Alert>
        </div></section>
        <section id="data"><h2>数据视图</h2>
          <div className="sample tree">
            <div><label className="cbui-label"><ListTree/>资源树</label>
            {['orders','customers','products'].map(name=>
              <button key={name} className="cbui-node" aria-current={resource===name} onClick={()=>select(name)}><Table2/>{name}</button>)}</div>
            <div><label className="cbui-label"><FileCode2/>只读 SQL 预览</label>
            <pre className="cbui-code">SELECT * FROM {resource} LIMIT 100;</pre></div>
          </div>
        </section>
        <section id="plugins"><h2>插件接入</h2>
          <p>在插件目录中创建 panel.html，使用宿主注入的控件样式。下面的片段只演示布局。</p>
          <div className="sample"><header><Plug/>panel.html<Button size="sm" onClick={()=>copy(snippet)}><Copy/>复制代码</Button></header>
            <pre className="cbui-code markup">{snippet}</pre></div>
          <p className="foot"><ShieldCheck/>沙箱会同步主题。请保留权限声明和消息校验，完整示例见 SDK 的 word-panel。</p>
        </section>
      </main>
    </div>
    {copied && <div className="notice" role="status"><Check/>已复制{copied===snippet?'代码':' '+copied}</div>}
  </>;
}
createRoot(document.getElementById('root')!).render(<Handbook/>);

// Run from verify-tool-query-ui.mjs after its isolated SQLite setup and live-query checks.
import assert from 'node:assert/strict';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';

export async function verifyWorkbenchViews({desktop,page,project,profile,install}) {
  const sdk=join(project,'examples','sdk');
  const sample='example.cell-stats';
  const other='independent.rows';
  const bound='independent.fields';
  await page.getByRole('button',{name:'扩展中心',exact:true}).click();
  await install(join(sdk,'workbench'),sample,true);
  async function author(template,id,name,views,code) {
    const dir=join(profile,id);
    const base=join(sdk,template);
    const source=JSON.parse(await readFile(join(base,'manifest.json'),'utf8'));
    source.extension.runtime.views=views;
    await mkdir(dir);
    await writeFile(join(dir,'manifest.json'),JSON.stringify({...source,id,name,author:'独立作者乙'}));
    await writeFile(join(dir,'index.mjs'),code??await readFile(join(base,'index.mjs')));
    await install(dir,id,true);
  }
  await author('workbench',other,'独立审阅',[
    {id:'review',slot:'workbench',label:'内容审阅'},{id:'prices',slot:'result',label:'价格核算'},
    {id:'fields',slot:'task',label:'字段清单',source:bound,output:'table'},
  ],`
    export function run({text,view}) {
      if(view.slot==='task' && view.id==='fields'){
        const input=JSON.parse(text);
        if(input.kind!=='task' || input.source!=='independent.fields' ||
          Object.keys(input).length!==3 || input.result.type!=='table' || !input.result.rows.length ||
          /sqlite|localhost|private-pq|never-send|验收|quotes|password|username/.test(text))
          throw Error('unexpected task data');
        return {type:'text',text:'已核对字段 '+input.result.rows[0][0]};
      }
      if(view.id!==(text==='台账'?'review':'prices'))throw Error('Wrong view');
      if(text==='台账')return {type:'text',text:'审阅成功'};
      const snapshot=JSON.parse(text);
      if(Object.keys(snapshot).length!==3 || JSON.stringify(snapshot.columns)!=='["c1"]' ||
        snapshot.kind!=='rows'||snapshot.rows.length!==1||snapshot.rows[0].length!==1||
        /sqlite|localhost|private-pq|never-send|验收|quotes|price|password|username/.test(text))
          throw Error('unexpected data');
      return {type:'text',text:'首行金额 '+snapshot.rows[0][0]};
    }
  `);
  await author('bound-tool',bound,'元数据审阅',[
    {id:'schema',slot:'workbench',label:'字段审阅'},{id:'count',slot:'workbench',label:'字段数量'},
  ],`
    export function run({text,view}){
      if(view.slot!=='workbench')throw Error('Wrong slot');
      const columns=JSON.parse(text).connections[0].columns;
      return view.id==='schema'?{type:'table',columns:['字段'],rows:columns.map(c=>[c.name])}:
        {type:'text',text:'字段数量 '+columns.length};
    }
  `);
  await install(join(sdk,'estimated-plan'),'example.estimated-plan',true);
  await page.getByRole('button',{name:'工作台',exact:true}).click();
  await desktop.evaluate(({dialog})=>{
    const checks=globalThis.viewsChecks={messages:[],approved:false};
    dialog.showMessageBox=async (_owner,opts)=>{
      if(opts.title!=='ConnBase · 插件权限'||opts.cancelId!==0||opts.defaultId!==0||
        !['仅本次允许工具处理此快照？','允许工具使用这个连接？','仅本次允许工具获取预计执行计划？'].includes(opts.message))
        throw Error('unexpected privilege');
      checks.messages.push(opts.detail);
      return {response:checks.approved?1:0};
    };
  });
  const prompts=()=>desktop.evaluate(()=>globalThis.viewsChecks.messages.filter(m=>!m.includes(' · 任务视图 ')));
  const taskPrompts=()=>desktop.evaluate(()=>globalThis.viewsChecks.messages.filter(m=>m.includes(' · 任务视图 ')));
  const button=(name,ctx=page)=>ctx.getByRole('button',{name,exact:true});
  const goto=async name=>{
    await page.keyboard.press('Control+k');
    const palette=page.getByRole('dialog',{name:'快速跳转'});
    await palette.getByRole('combobox').fill(name);
    await palette.getByRole('option').filter({hasText:name}).first().click();
    await palette.waitFor({state:'hidden'});
  };
  const first=page.getByRole('checkbox',{name:'选择第 1 行',exact:true});
  const picker=page.getByRole('combobox',{name:'插件结果视图',exact:true});
  const dialog=page.getByRole('dialog');
  const taskPicker=ctx=>ctx.getByRole('combobox',{name:'任务结果视图',exact:true});
  const taskDialog=page.getByRole('dialog',{name:'核对任务结果'});
  async function taskPreview(ctx,key){
    const options=await taskPicker(ctx).locator('option').evaluateAll(items=>items.map(o=>o.value).filter(Boolean));
    assert.deepEqual(options,[key]);
    await taskPicker(ctx).selectOption(key);
    return JSON.parse(await taskDialog.locator('pre').innerText());
  }
  async function preview(id,plain=false) {
    await picker.selectOption(id);
    assert.equal(await dialog.getByLabel('接收工具').count(),0);
    assert.equal(await dialog.getByLabel('快照内容').count(),0);
    await dialog.getByRole('checkbox',{name:'price',exact:true}).check();
    if(plain)await dialog.getByLabel('price 脱敏规则').selectOption('plain');
    await button('预览快照').click();
    return JSON.parse(await dialog.getByLabel('快照完整内容').innerText());
  }
  assert.equal(await picker.count(),0);
  await first.check();
  await picker.waitFor();
  const values=await picker.locator('option').evaluateAll(items=>items.map(o=>o.value).filter(Boolean));
  assert.deepEqual(values.sort(),[sample+'/columns',sample+'/size',other+'/prices'].sort());
  assert.deepEqual(await preview(sample+'/columns'),{kind:'rows',columns:['c1'],rows:[['***']]});
  await button('确认本次授权').click();
  await dialog.getByText(/已取消本次授权/).waitFor();
  await button('取消').click();
  assert.equal(await page.getByLabel('结果视图 · 列值统计').count(),0);
  await desktop.evaluate(()=>{globalThis.viewsChecks.approved=true;});
  assert.deepEqual(await preview(sample+'/columns'),{kind:'rows',columns:['c1'],rows:[['***']]});
  await button('确认本次授权').click();
  const stats=page.getByRole('region',{name:'结果视图 · 列值统计'});
  const row=stats.getByRole('row').last();
  await row.waitFor();
  assert.deepEqual(await row.getByRole('cell').allTextContents(),['c1','1','0','1']);
  await button('返回原表').click();
  await button('查看 列值统计').click();
  await stats.waitFor();
  await button('返回原表').click();
  assert.equal((await prompts()).length,2);
  await preview(sample+'/size');
  await button('确认本次授权').click();
  const size=page.getByRole('region',{name:'结果视图 · 快照大小'});
  await size.getByText('1 行，1 列',{exact:true}).waitFor();
  await button('返回原表').click();
  await picker.selectOption(sample+'/columns');
  await stats.waitFor();
  assert.equal(await dialog.count(),0);
  await button('清除视图',stats).click();
  await button('查看 快照大小').click();
  await size.waitFor();
  await button('返回原表').click();
  const reviews=await prompts();
  assert.equal(reviews.length,3);
  assert.match(reviews[1],/列值统计 · columns/);
  assert.match(reviews[2],/快照大小 · size/);
  await first.uncheck();
  assert.equal(await picker.count(),0);
  await first.check();
  assert.equal(await button('查看 列值统计').count(),0);
  assert.equal(await button('查看 快照大小').count(),0);
  console.log('PASS two results in the same package, separate grants, refocus and close just one');
  console.log('PASS masked grid snapshot, native denial, inline table, no replay, invalidation on selection change');

  await goto('字符统计');
  const text=page.getByRole('region',{name:'字符统计',exact:true});
  await text.getByLabel('输入文本').fill('Hello世界');
  await button('运行',text).click();
  await text.getByText('字符数 7',{exact:true}).waitFor();
  const originalBounds=await desktop.evaluate(({BrowserWindow})=>{
    const [win]=BrowserWindow.getAllWindows();
    const before=win.getBounds();
    win.setSize(1024,660);
    return before;
  });
  const initialTheme=await page.locator('html').getAttribute('data-cb-theme');
  const toggle=async target=>{
    await page.locator('button[title="'+(target==='dark'?'切换深色主题':'切换浅色主题')+'"]').click();
    await page.locator('html[data-cb-theme="'+target+'"]').waitFor();
  };
  await toggle(initialTheme==='dark'?'light':'dark');
  const report=sample+'/report';
  assert.deepEqual(await taskPreview(text,report),
    {kind:'task',source:sample,result:{type:'text',text:'字符数 7'}});
  const within=await taskDialog.evaluate(el=>{
    const bounds=el.getBoundingClientRect();
    return bounds.left>=0 && bounds.right<=innerWidth && bounds.top>=0 && bounds.bottom<=innerHeight &&
      el.contains(document.activeElement);
  });
  assert.ok(within,'task preview must fit and receive focus');
  await taskDialog.getByRole('button',{name:'取消',exact:true}).click();
  await taskDialog.waitFor({state:'hidden'});
  assert.equal((await taskPrompts()).length,0);
  await taskPreview(text,report);
  await desktop.evaluate(()=>{globalThis.viewsChecks.approved=false;});
  await button('确认本次授权',taskDialog).click();
  await taskDialog.getByText(/已取消本次授权/).waitFor();
  await page.keyboard.press('Escape');
  await taskDialog.waitFor({state:'hidden'});
  assert.equal(await text.getByRole('table').count(),0);
  await desktop.evaluate(()=>{globalThis.viewsChecks.approved=true;});
  await taskPreview(text,report);
  await button('确认本次授权',taskDialog).click();
  await text.getByRole('cell',{name:'7',exact:true}).waitFor();
  await toggle(initialTheme);
  await text.getByRole('cell',{name:'7',exact:true}).waitFor();
  assert.equal(await text.getByLabel('输入文本').inputValue(),'Hello世界');
  await desktop.evaluate(({BrowserWindow},bounds)=>BrowserWindow.getAllWindows()[0].setBounds(bounds),originalBounds);
  console.log('PASS 1024x660 task preview focus and retained result on both theme switches');
  await button('返回任务结果',text).click();
  await text.getByText('字符数 7',{exact:true}).waitFor();
  assert.equal((await taskPrompts()).length,2);
  console.log('PASS task view preview, cancel, native denial, approval, output and return to original');
  await goto('文本行数');
  const lines=page.getByRole('region',{name:'文本行数',exact:true});
  assert.equal(await lines.getByLabel('输入文本').inputValue(),'');
  await lines.getByLabel('输入文本').fill('first\nsecond');
  await button('运行',lines).click();
  await lines.getByText('文本行数 2',{exact:true}).waitFor();
  await goto('字符统计');
  await text.getByText('字符数 7',{exact:true}).waitFor();
  await button('切换标签页 文本行数').click();
  assert.equal(await lines.getByLabel('输入文本').inputValue(),'first\nsecond');
  await button('关闭标签页 文本行数').click();
  assert.equal(await button('切换标签页 字符统计').count(),1);
  await goto('内容审阅');
  const second=page.getByRole('region',{name:'内容审阅',exact:true});
  assert.equal(await second.getByLabel('输入文本').inputValue(),'');
  await second.getByLabel('输入文本').fill('台账');
  await button('运行',second).click();
  await second.getByText('审阅成功',{exact:true}).waitFor();
  assert.equal(await taskPicker(second).count(),0);
  await button('切换标签页 字符统计').press('Enter');
  assert.equal(await text.getByLabel('输入文本').inputValue(),'Hello世界');
  await text.getByText('字符数 7',{exact:true}).waitFor();
  await button('关闭标签页 字符统计').click();
  await goto('字符统计');
  assert.equal(await text.getByLabel('输入文本').inputValue(),'');
  assert.equal((await prompts()).length,3);
  console.log('PASS command palette, isolated author tabs, keyboard switch, close and reopen');

  const search=page.getByLabel('搜索数据源',{exact:true});
  await search.fill('quotes');
  await page.getByRole('button',{name:/^打开 .*quotes/}).first().press('Shift+F10');
  assert.equal(await page.getByRole('menuitem',{name:/执行计划分析/}).count(),0);
  await page.getByRole('menuitem',{name:'元数据审阅 · 来源 · 字段审阅',exact:true}).click();
  const fields=page.getByRole('region',{name:/^字段审阅 · 来源 .*quotes$/});
  assert.ok(await fields.getByLabel('来源 · 连接').isDisabled());
  assert.ok(await fields.getByLabel('来源 · 数据表').isDisabled());
  await fields.getByRole('checkbox',{name:'price',exact:true}).check();
  await button('授权来源',fields).click();
  await button('运行',fields).click();
  await fields.getByRole('cell',{name:'price',exact:true}).waitFor();
  assert.deepEqual(await taskPreview(fields,other+'/fields'),{kind:'task',source:bound,
    result:{type:'table',columns:['字段'],rows:[['price']]}});
  await button('确认本次授权',taskDialog).click();
  await fields.getByText('已核对字段 price',{exact:true}).waitFor();
  const taskLogs=await taskPrompts();
  assert.equal(taskLogs.length,3);
  for(const expected of [bound,other,'字段清单','独立作者乙'])assert.ok(taskLogs[2].includes(expected));
  assert.doesNotMatch(taskLogs[2],/price|quotes|password|localhost|private-pq|never-send/);
  await page.getByRole('button',{name:/^打开 .*quotes/}).first().press('Shift+F10');
  await page.getByRole('menuitem',{name:'元数据审阅 · 来源 · 字段数量',exact:true}).click();
  const count=page.getByRole('region',{name:/^字段数量 · 来源 .*quotes$/});
  await button('运行',count).click();
  await count.getByText('字段数量 1',{exact:true}).waitFor();
  assert.equal(await taskPicker(count).count(),0);
  await page.getByRole('button',{name:/^切换标签页 字段审阅 · 来源 .*quotes$/}).click();
  await fields.getByText('已核对字段 price',{exact:true}).waitFor();
  await search.fill('');
  await page.getByText('插件查询验收',{exact:true}).first().click({button:'right'});
  await button('本连接工具授权',page.locator('.ct-menu')).click();
  await button('撤销授权',dialog).click();
  await dialog.getByText('本连接暂无工具授权。',{exact:true}).waitFor();
  await button('完成',dialog).click();
  await button('授权来源',fields).waitFor();
  assert.ok(await button('运行',fields).isDisabled());
  assert.equal(await fields.getByRole('table').count(),0);
  assert.equal(await fields.getByText('已核对字段 price',{exact:true}).count(),0);
  assert.equal(await button('返回任务结果',fields).count(),0);
  console.log('PASS cross-package task view, source and shape requirements, revocation clears derived output');
  await page.getByRole('button',{name:/^切换标签页 字段数量 · 来源 .*quotes$/}).click();
  await button('授权来源',count).waitFor();
  assert.equal(await count.getByText('字段数量 1',{exact:true}).count(),0);
  console.log('PASS anchored table workbench and revocation from the connection while the tab stays open');

  await page.keyboard.press('Control+t');
  const editor=page.locator('.cm-content:visible').first();
  await editor.focus();
  await page.keyboard.press('Control+a');
  await page.keyboard.insertText('SELECT price,note FROM quotes ORDER BY id');
  await page.keyboard.press('Control+Enter');
  await page.getByRole('cell',{name:'47',exact:true}).waitFor();
  console.log('PASS SQL editor returned the current value 47');
  await first.check();
  const selected=await preview(other+'/prices',true);
  assert.deepEqual(selected.columns,['c1']);
  assert.deepEqual(selected.rows.map(r=>r.map(Number)),[[47]]);
  await button('确认本次授权').click();
  const result=page.getByRole('region',{name:'结果视图 · 价格核算'});
  await result.getByText('首行金额 47',{exact:true}).waitFor();
  console.log('PASS result view processed the single approved column');
  assert.doesNotMatch(await result.innerText(),/private-pq|never-send|localhost|password|quotes/);
  const logs=await prompts();
  assert.equal(logs.length,5);
  assert.match(logs[4],/独立作者乙/);
  await button('扩展中心').click();
  const rowOther=page.locator('[data-plugin="'+other+'"]');
  await button('停用',rowOther).click();
  await button('启用',rowOther).waitFor();
  await button('工作台').click();
  await result.waitFor({state:'hidden'});
  await first.waitFor();
  assert.equal(await button('切换标签页 内容审阅').count(),0);
  assert.equal(await picker.locator('option').evaluateAll(items=>items.some(o=>o.value==='independent.rows/prices')),false);
  assert.equal(await button('切换标签页 字符统计').count(),1);
  console.log('PASS SQL result view on approved alias only, disable removes both surfaces and preserves independent work');
  const close=page.getByRole('button',{name:/^关闭标签页 SQL 查询 [0-9]+$/});
  await close.click();
  await button('放弃更改',page.getByRole('dialog').filter({hasText:'脚本尚未保存'})).click();
  await close.waitFor({state:'detached'});
  await goto('执行计划分析');
  const planner=page.locator('.qs-panel:visible');
  const database=planner.getByLabel('估算 · 默认库',{exact:true});
  await database.selectOption('products.sqlite');
  await button('授权估算',planner).click();
  await button('撤销估算授权',planner).waitFor();
  assert.equal((await prompts()).length,6);
  const input=planner.getByLabel('输入文本');
  await input.fill('EXPLAIN ANALYZE SELECT * FROM quotes');
  await button('运行',planner).click();
  await planner.getByRole('alert').filter({hasText:/预计执行计划/}).waitFor();
  assert.equal((await prompts()).length,6);
  const stmt='SELECT price FROM quotes WHERE id = 1';
  await input.fill(stmt);
  await desktop.evaluate(()=>{globalThis.viewsChecks.approved=false;});
  await button('运行',planner).click();
  await planner.getByText(/已取消本次预计执行计划/).waitFor();
  assert.equal(await planner.getByRole('table').count(),0);
  await desktop.evaluate(()=>{globalThis.viewsChecks.approved=true;});
  await button('运行',planner).click();
  const plan=planner.getByRole('table',{name:'插件输出'});
  await plan.getByText(/SEARCH quotes/i).waitFor();
  const messages=await prompts();
  assert.equal(messages.length,8);
  for(const detail of messages.slice(-2)) {
    assert.ok(detail.endsWith('EXPLAIN QUERY PLAN '+stmt));
    assert.ok(detail.includes('products.sqlite'));
    assert.doesNotMatch(detail,/never-send|private-pq|localhost|password|ANALYZE/);
  }
  assert.doesNotMatch(await plan.innerText(),/never-send|private-pq|localhost|password|SELECT|\b47\b/);
  await button('撤销估算授权',planner).click();
  await button('授权估算',planner).waitFor();
  assert.ok(await button('运行',planner).isDisabled());
  assert.equal(await plan.count(),0);
  console.log('PASS SDK planner, explicit database, reject ANALYZE, native deny/allow and plan-only output');
}

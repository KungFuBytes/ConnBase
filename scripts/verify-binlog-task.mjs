// Optional --task-view pass in verify-binlog-range.mjs, in its isolated application profile.
import {execFileSync} from 'node:child_process';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import assert from 'node:assert/strict';

const id='demo.page-summary';

export async function installTaskView({root,profile,app,page,env}){
  const source=join(profile,'task-view'),archive=join(profile,'task-view.cbp');
  await mkdir(source);
  const original=JSON.parse(await readFile(join(root,'examples/sdk/workbench/manifest.json'),'utf8'));
  original.extension.runtime.views=[{id:'totals',slot:'task',label:'核对事件报告',source:'tools.binlog',output:'table'}];
  await writeFile(join(source,'manifest.json'),JSON.stringify({...original,id,name:'事件报告测试',author:'独立测试作者'}));
  await writeFile(join(source,'index.mjs'),`
    export function run({text,view}){
      const {kind,source,result}=JSON.parse(text);
      if(view?.slot!=='task' || view.id!=='totals' || kind!=='task'||source!=='tools.binlog'||
        result.type!=='table'||!result.rows.length)throw Error('unexpected task');
      return {type:'text',text:'事件报告共 '+result.rows.length+' 行'};
    }`);
  execFileSync(process.execPath,[join(root,'dist-sdk','cli.cjs'),'pack',source,archive],{cwd:profile,env,windowsHide:true});
  await app.evaluate(({dialog},file)=>{
    const open=dialog.showOpenDialog;
    dialog.showOpenDialog=async()=>{dialog.showOpenDialog=open;return {canceled:false,filePaths:[file]};};
  },archive);
  const installed=await page.evaluate(async key=>{
    const {tools}=window.nexusApi;
    const p=await tools.preview();
    if(p.tool.id!==key)return false;
    return (await tools.install(p.token)).some(t=>t.id===key && t.enabled);
  },id);
  assert.ok(installed);
}

export async function verifyTaskReport({app,page}){
  const details=page.locator('.qs-analysis details:visible').first();
  await details.waitFor();
  if(!await details.evaluate(el=>el.open))await details.locator('summary').click();
  const table=details.getByRole('table',{name:'插件输出'});
  const rows=await table.locator('tbody tr').evaluateAll(items=>items.map(row=>[...row.cells].map(c=>c.innerText)));
  assert.ok(rows.length>0);
  await details.getByRole('combobox',{name:'任务结果视图'}).selectOption(id+'/totals');
  const review=page.getByRole('dialog',{name:'核对任务结果'});
  const text=await review.locator('pre').innerText();
  const snapshot=JSON.parse(text);
  assert.deepEqual(Object.keys(snapshot).sort(),['kind','result','source']);
  assert.equal(snapshot.kind,'task');
  assert.equal(snapshot.source,'tools.binlog');
  assert.deepEqual(Object.keys(snapshot.result).sort(),['columns','rows','type']);
  assert.equal(snapshot.result.type,'table');
  assert.deepEqual(snapshot.result.rows.map(r=>r.map(String)),rows);
  assert.doesNotMatch(text,/INSERT INTO|UPDATE [`a-z]+ SET|table_id|mysql-bin\.|localhost|127\.0\.0\.1|password|serverId|connectionId|events|private-/i);
  await app.evaluate(({dialog})=>{
    const previous=dialog.showMessageBox;
    dialog.showMessageBox=async(_owner,options)=>{
      dialog.showMessageBox=previous;
      if(options.title!=='ConnBase · 插件权限' || options.defaultId!==0 || !options.detail.includes('核对事件报告') ||
        !options.detail.includes('tools.binlog') || !options.detail.includes('demo.page-summary'))throw Error('wrong prompt');
      return {response:1};
    };
  });
  await review.getByRole('button',{name:'确认本次授权'}).click();
  await details.getByText('事件报告共 '+rows.length+' 行',{exact:true}).waitFor();
  await page.getByLabel('分析参数',{exact:true}).fill('next');
  await details.waitFor({state:'hidden'});
  console.log('PASS Binlog task view received only the displayed table, parameter edit dropped the derived report');
}

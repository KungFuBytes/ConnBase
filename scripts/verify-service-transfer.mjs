// Exercise the desktop picker and native consent in an isolated verification profile.
// Only temporary service logins are passed to this helper.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';

export async function transferServices({app,page,work,send,phrase,logins,secrets}){
  const file=join(work,'service-logins.cbsync');
  await app.evaluate(({dialog},{file,logins})=>{
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});
    dialog.showSaveDialog=async()=>({canceled:false,filePath:file});
    dialog.showMessageBox=async(_,opts)=>{
      if(opts.title!=='确认工作台同步'||opts.defaultId!==0||opts.cancelId!==0||
        !opts.detail.includes('含 '+logins+' 项同步服务凭据'))throw Error('Unexpected confirmation');
      return {response:1};
    };
  },{file,logins});
  const dialog=page.getByRole('dialog');
  const button=name=>page.getByRole('button',{name,exact:true});
  const click=name=>button(name).click();
  const field=name=>dialog.getByLabel(name,{exact:true});
  const hidden=text=>{for(const v of [phrase,...secrets])assert.ok(!text.includes(v));};
  await click('同步工作台');
  if(!send)await field('操作').selectOption('receive');
  await field('同步口令').fill(phrase);
  if(send){
    await field('再次输入同步口令').fill(phrase);
    await click('选择保存内容');
    await click('清空连接');
    await click('清空界面设置');
  }else{
    await click('选择文件并预览');
    await button('选择恢复内容').waitFor();
    assert.equal(await button('确认恢复').isDisabled(),true);
    await click('选择恢复内容');
  }
  const section=dialog.locator('details').filter({hasText:'同步服务凭据'});
  await section.locator('summary').click();
  const boxes=section.getByRole('checkbox');
  assert.equal(await boxes.count(),logins);
  for(let i=0;i<logins;i++){
    assert.equal(await boxes.nth(i).isChecked(),false);
    await boxes.nth(i).check();
  }
  hidden(await dialog.innerText());
  if(send){
    await click('使用所选内容');
    await click('选择文件并预览');
  }else await click('更新预览');
  await button('返回修改').waitFor();
  hidden(await dialog.innerText());
  await click(send?'确认保存':'确认恢复');
  await dialog.waitFor({state:'hidden'});
  hidden(await readFile(file,'utf8'));
}

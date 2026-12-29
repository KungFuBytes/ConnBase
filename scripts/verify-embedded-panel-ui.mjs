import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {checkPanelTheme} from '../tests/fixtures/panelTheme.mjs';

// Called in the isolated desktop profile after closing the independent SDK sample window.
export async function verifyEmbeddedPanel({desktop,page,words,openLibrary,shot}){
  const button=(name,root=page)=>root.getByRole('button',{name,exact:true});
  const slot=page.locator('[data-panel-slot="example.word-panel"]');
  const inspect=()=>desktop.evaluate(({BrowserWindow,WebContentsView})=>{
    const owner=BrowserWindow.getAllWindows()[0];
    return owner.contentView.children.filter(v=>v instanceof WebContentsView).map(v=>({
      id:v.webContents.id,visible:v.getVisible(),bounds:v.getBounds(),zoom:owner.webContents.getZoomFactor(),
      isolated:v.webContents.session!==owner.webContents.session,
    }));
  });
  async function waitFor(condition,message){
    const end=Date.now()+10000;
    let state;
    do{
      state=await inspect();
      if(condition(state))return state;
      await delay(50);
    }while(Date.now()<end);
    throw Error(message+' '+JSON.stringify(state));
  }
  const visible=()=>waitFor(s=>s.length===1 && s[0].visible,'expected a visible child');
  const absent=()=>waitFor(s=>s.length===0,'expected all child views to close');
  const hidden=()=>waitFor(s=>s.length===1 && !s[0].visible,'expected hidden child');
  async function checkBounds(){
    const rect=await slot.boundingBox();
    assert.ok(rect);
    const [view]=await waitFor(([v])=>v?.visible && ['x','y','width','height'].every(k=>
      Math.abs(rect[k]*v.zoom-v.bounds[k])<2),'panel bounds mismatch '+JSON.stringify(rect));
    assert.equal(view.isolated,true);
    return view.id;
  }
  await button('在工作台打开面板',words).click();
  await slot.waitFor();
  await visible();
  const id=await checkBounds();
  assert.equal(await desktop.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().length),1);
  const child=desktop.context().pages().find(p=>p!==page && p.url().startsWith('data:text/html'));
  assert.ok(child,'Playwright did not find the embedded document');
  child.setDefaultTimeout(10000);
  const frame=child.frameLocator('iframe');
  const light=await checkPanelTheme(page,frame,'light');
  assert.equal(await child.locator('iframe').getAttribute('sandbox'),'allow-scripts allow-forms');
  assert.equal(await child.evaluate(()=>typeof window.nexusApi),'undefined');
  assert.deepEqual(await frame.locator('body').evaluate(()=>{
    let parentAccess=false;
    try{parentAccess=!!parent.document.body;}catch{}
    return [typeof window.nexusApi,typeof window.require,typeof window.process,parentAccess];
  }),['undefined','undefined','undefined',false]);
  const input=frame.getByLabel('统计文本',{exact:true});
  await input.fill('one two');
  await button('开始统计',frame).click();
  await frame.getByText('统计完成',{exact:true}).waitFor();
  async function retained(){
    assert.equal(await input.inputValue(),'one two');
    assert.deepEqual(await frame.locator('strong').allTextContents(),['2','7','1']);
    assert.equal(await checkBounds(),id);
  }
  await retained();
  await shot('embedded',child);
  await page.locator('button[title="切换深色主题"]').click();
  assert.notEqual(await checkPanelTheme(page,frame,'dark'),light);
  await retained();
  await shot('embedded-dark',child);
  await page.locator('button[title="切换浅色主题"]').click();
  assert.equal(await checkPanelTheme(page,frame,'light'),light);
  const before=await desktop.evaluate(({BrowserWindow})=>{
    const owner=BrowserWindow.getAllWindows()[0],bounds=owner.getBounds();
    owner.setSize(1024,660);
    return bounds;
  });
  await page.waitForFunction(()=>innerWidth<=1024);
  await retained();
  const divider=page.getByRole('separator',{name:'调整侧栏宽度'});
  const collapsed=!await divider.isVisible();
  if(collapsed)await page.locator('button[title="折叠或展开侧边栏"]').click();
  await divider.waitFor();
  await retained();
  await divider.press('ArrowRight');
  await retained();
  await divider.press('ArrowLeft');
  if(collapsed)await page.locator('button[title="折叠或展开侧边栏"]').click();
  await desktop.evaluate(({BrowserWindow},bounds)=>BrowserWindow.getAllWindows()[0].setBounds(bounds),before);
  await page.waitForFunction(width=>Math.abs(innerWidth-width)<3,before.width);
  await retained();
  for(const zoom of [1.25,1]){
    await desktop.evaluate(({BrowserWindow},factor)=>BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(factor),zoom);
    await page.waitForFunction(width=>Math.abs(innerWidth-width)<3,before.width/zoom);
    await retained();
  }
  console.log('PASS embedded guest isolation, theme, small window, zoom, splitter and retained output');
  async function shortcut(keyCode,modifiers=[]){
    await button('进入面板').click();
    await input.focus();
    const state=await desktop.evaluate(({webContents},{id,keyCode,modifiers})=>{
      const contents=webContents.fromId(id);
      const events=[];
      const listen=(_event,e)=>events.push([e.key,e.type,e.control]);
      contents.on('before-input-event',listen);
      const focused=contents.isFocused();
      contents.sendInputEvent({type:'keyDown',keyCode,modifiers});
      contents.sendInputEvent({type:'keyUp',keyCode,modifiers});
      return new Promise(resolve=>setTimeout(()=>{
        contents.off('before-input-event',listen);
        resolve({events,focused});
      },80));
    },{id,keyCode,modifiers});
    assert.ok(state.focused);
    assert.deepEqual(state.events[0],[keyCode==='K'?'k':keyCode,'keyDown',modifiers.includes('control')]);
  }
  await shortcut('Escape');
  await page.waitForFunction(()=>document.activeElement?.textContent==='进入面板');
  await shortcut('K',['control']);
  const palette=page.getByRole('dialog',{name:'快速跳转'});
  await palette.waitFor();
  await hidden();
  const denied=await frame.locator('body').evaluate(()=>new Promise(resolve=>{
    const listener=event=>{
      if(event.source!==parent || event.data?.type!=='connbase.result' || event.data.id!=='hidden-check')return;
      window.removeEventListener('message',listener);
      resolve({error:typeof event.data.error==='string',result:'result' in event.data});
    };
    window.addEventListener('message',listener);
    parent.postMessage({type:'connbase.run',id:'hidden-check',text:'unapproved'},'*');
    setTimeout(()=>resolve(null),3000);
  }));
  assert.deepEqual(denied,{error:true,result:false});
  await palette.getByRole('combobox').fill('example.word-panel');
  await palette.getByRole('option').filter({hasText:'字词面板 · 面板'}).last().click();
  await visible();
  await retained();
  console.log('PASS Escape, command palette overlay, hidden run denied and refocus the same panel tab');
  await openLibrary();
  await hidden();
  await button('在工作台打开面板',words).click();
  await visible();
  await retained();
  await button('关闭标签页 字词面板 · 面板').click();
  await absent();
  assert.equal(await desktop.evaluate(({webContents},id)=>!!webContents.fromId(id),id),false);
  await page.keyboard.press('Control+k');
  await palette.getByRole('combobox').fill('example.word-panel');
  await palette.getByRole('option').filter({hasText:'字词面板 · 面板'}).last().click();
  const [reopened]=await visible();
  assert.notEqual(reopened.id,id);
  await openLibrary();
  await hidden();
  await button('停用',words).click();
  await button('启用',words).waitFor();
  await absent();
  assert.equal(await slot.count(),0);
  await button('启用',words).click();
  await button('在工作台打开面板',words).waitFor();
  console.log('PASS switching pages preserves panel, close and disable destroy isolated contents');
}

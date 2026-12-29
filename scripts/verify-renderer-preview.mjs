// Run after the renderer build. The web preview must work without a desktop preload.
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {preview} from 'vite';

const server=await preview({preview:{host:'127.0.0.1',port:0,strictPort:true},logLevel:'silent'});
let browser;
try{
  browser=await chromium.launch();
  const page=await browser.newPage({viewport:{width:1050,height:700}});
  page.setDefaultTimeout(6000);
  const errors=[];
  page.on('pageerror',err=>errors.push(err.message));
  page.on('console',msg=>{if(msg.type()==='error')errors.push(msg.text());});
  const origin='http://127.0.0.1:'+server.httpServer.address().port;
  await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
  await page.goto(origin);
  assert.equal(await page.evaluate(()=>typeof window.nexusApi),'undefined');
  await page.getByRole('button',{name:'扩展中心',exact:true}).click();
  await page.getByRole('heading',{name:'扩展中心',exact:true}).waitFor();
  await page.getByRole('button',{name:'工作台',exact:true}).click();
  await page.getByText('连接工作台',{exact:true}).waitFor();
  assert.deepEqual(errors,[]);
  console.log('PASS isolated browser preview opens the workspace and extension center without Electron IPC');
}finally{
  await browser?.close();
  server.httpServer.closeAllConnections();
  await server.close();
}

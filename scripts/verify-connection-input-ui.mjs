// Used by verify-connector-fields-ui with a disposable host, key and profile.
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import assert from 'node:assert/strict';

export const inputForm={driver:'formchallenge',name:'交互验证样例',capabilities:['connection.input'],
  fields:[{key:'expire',label:'短时验证',type:'boolean',default:false}]};

export const inputDriver=String.raw`
  exports.createAdapter=(config,host,port)=>{
    let answer;
    return {kind:'sql',async connect(signal,ui){
      if(host!=='127.0.0.1')throw Error('loopback only');
      try{
        answer=await ui.requestInput({kind:'secret',title:'登录验证',prompt:'一次性验证码',
          timeoutMs:config.driverOptions.expire?650:30000});
      }catch{return;} // The host must stop the attempt despite a driver swallowing a rejection.
      const name=await ui.requestInput({kind:'text',prompt:'访问用途'});
      const account=await ui.requestInput({kind:'choice',prompt:'选择账号',choices:[
        {label:'分析员',value:'analyst'},{label:'访客',value:'guest'}]});
      const confirm=await ui.requestInput({kind:'confirm',prompt:'确认使用所选账号？'});
      await new Promise((resolve,reject)=>{
        const socket=require('node:net').createConnection({host,port,signal});
        let result='';
        socket.setTimeout(5000,()=>socket.destroy(Error('timeout')));
        socket.once('error',reject);
        socket.once('connect',()=>socket.write(JSON.stringify([answer,name,account,confirm])+'\n'));
        socket.on('data',chunk=>{result+=chunk.toString();});
        socket.once('end',()=>result==='OK'?resolve():reject(Error('not accepted')));
      });
    },async disconnect(){answer=undefined;},async ping(){
      const version=answer;answer=undefined;return {latencyMs:1,version};
    }};
  };
`;

export async function verifyConnectionInput({page,profile,create,get,button,saved,save}){
  const secret=randomUUID();
  let accepted=0,leaked=false;
  const log=line=>{if(line.text().includes(secret))leaked=true;};
  page.on('console',log);
  const server=createServer(socket=>{
    let payload='';
    socket.on('error',()=>{});
    socket.setTimeout(5000,()=>socket.destroy());
    socket.on('data',chunk=>{
      payload+=chunk.toString();
      if(payload.length>200)return socket.destroy();
      if(!payload.endsWith('\n'))return;
      if(payload===JSON.stringify([secret,'audit','analyst','confirmed'])+'\n'){
        accepted++;
        socket.end('OK');
      }else socket.end('NO');
    });
  });
  const ask=title=>page.getByRole('dialog',{name:title,exact:true});
  const respond=async title=>{
    const dialog=ask(title);
    const otp=dialog.getByLabel('一次性验证码',{exact:true});
    await otp.waitFor();
    assert.ok(await otp.evaluate(e=>e===document.activeElement && e.type==='password' && e.autocomplete==='off'));
    assert.match(await dialog.innerText(),/交互测试 · LOCAL/);
    assert.match(await dialog.innerText(),/drivers\.formchallenge/);
    assert.ok(await dialog.getByRole('button',{name:'提交验证'}).isDisabled());
    await otp.fill(secret);
    await otp.press('Enter');
    const usage=dialog.getByLabel('访问用途',{exact:true});
    await usage.fill('audit');
    assert.ok(!(await dialog.innerText()).includes(secret));
    await usage.press('Enter');
    const select=dialog.getByLabel('选择账号',{exact:true});
    await select.selectOption('analyst');
    await dialog.getByRole('button',{name:'提交验证'}).click();
    await dialog.getByText('确认使用所选账号？',{exact:true}).waitFor();
    assert.ok(await dialog.getByRole('button',{name:'取消验证'}).evaluate(e=>e===document.activeElement));
    await dialog.getByRole('button',{name:'确认并继续'}).click();
    await dialog.waitFor({state:'hidden'});
  };
  try{
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    await create(inputForm.driver);
    await get('连接名称').fill('交互测试');
    await get('端口').fill(String(server.address().port));
    await button('测试连接').click();
    const test=ask('测试连接验证');
    await test.getByLabel('一次性验证码').waitFor();
    await page.keyboard.press('Escape');
    await page.getByText('已取消连接验证。',{exact:true}).waitFor();
    await get('短时验证').selectOption('true');
    await button('测试连接').click();
    await test.waitFor();
    await test.waitFor({state:'hidden'});
    await page.getByText('连接验证超时。',{exact:true}).waitFor();
    assert.equal(accepted,0);
    console.log('PASS keyboard dismissal and timed-out challenge block the connector even when it ignores cancellation');
    await get('短时验证').selectOption('false');
    await button('测试连接').click();
    await respond('测试连接验证');
    await page.getByText(/连接测试通过/).first().waitFor();
    assert.equal(accepted,1);
    assert.ok(!(await page.locator('body').innerText()).includes(secret));
    await save();
    const rows=await saved();
    const item=rows.find(c=>c.name==='交互测试');
    assert.ok(item && !JSON.stringify(rows).includes(secret) && !item.savedSecrets);
    const pending=page.evaluate(id=>window.nexusApi.connections.connect(id),item.id);
    await respond('连接验证');
    const state=await pending;
    assert.equal(state.status,'connected');
    assert.equal(accepted,2);
    const statuses=await page.evaluate(()=>window.nexusApi.connections.getStatuses());
    assert.ok(!JSON.stringify([state,statuses]).includes(secret));
    await page.evaluate(id=>window.nexusApi.connections.disconnect(id),item.id);
    const diagnostics=await readFile(join(profile,'diagnostics.json'),'utf8');
    assert.ok(!diagnostics.includes(secret)&&!leaked);
    console.log('PASS test and connect with secret, text, choice and confirmation through real loopback service, no echo in profile, status, logs');
  }finally{
    server.close();
    page.off('console',log);
  }
}

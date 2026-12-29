// Exercise AgentPanel and the real conversation/store logic with an in-memory IPC double.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { build as buildCss } from 'vite';

const bundle = await build({
  stdin: { loader: 'tsx', resolveDir: process.cwd(), contents: `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { AgentPanel } from './src/renderer/components/agent/AgentPanel';
    import { useAppStore } from './src/renderer/store/useAppStore';
    const connections = ['left','right','offline','unused'].map(id => ({
      id, name:id==='unused'?'长名称'.repeat(38):'订单库', type:'sqlite', database:'sales',
      updatedAt:'v1', env:id==='right'?'prod':'local',
    }));
    const statuses = Object.fromEntries(connections.map(c => [c.id,{
      status:c.id==='offline'?'disconnected':'connected',connectedAt:'s1',
    }]));
    const agentConfig = {
      activeProfileId:'local', permissionMode:'auto', schemaOnlyPrivacy:false, offlineMode:true,
      profiles:[{ id:'local', kind:'openai-compatible', model:'mock-model', baseUrl:'http://127.0.0.1/v1' }],
    };
    useAppStore.setState({ connections, statuses, agentConfig, agentPanelOpen:true });
    const log = window.aiTest = { runs:[], authorized:[], released:[],
      state:() => useAppStore.getState().tabs,
      reopen:() => useAppStore.getState().toggleAgentPanel(true),
      reconnect:() => useAppStore.setState({statuses:{...statuses,right:{status:'connected',connectedAt:'s2'}}}),
    };
    let emit;
    window.nexusApi = { plugins:{onPanelAi:()=>()=>{}}, agent:{
      onStream:handler => { emit = handler; return () => { emit=undefined; }; },
      authorizeTargets:async scope => { log.authorized.push(scope); return 'read-'+log.authorized.length; },
      releaseTargets:async grant => { log.released.push(grant); },
      run:async req => {
        log.runs.push(req);
        emit({runId:req.runId,type:'tool-end',toolCall:{
          id:'id1',label:'执行 SQL EXPLAIN 计划',name:'sql_explain',args:{sql:'SELECT 1'},status:'completed',
          connectionName:'订单库',connectionEnv:'prod',connectionId:'right',risk:'read',
          evidence:{number:1,connectionRevision:'v1',connectedAt:'s1',database:'sales',sql:'EXPLAIN QUERY PLAN SELECT 1'},
          resultData:{rows:[{type:'mock-plan'}]},
        }});
        emit({runId:req.runId,type:'done',finalText:'见 [证据 1]。未知 [证据 9]。'});
      },
    }};
    createRoot(document.getElementById('root')).render(<React.StrictMode><AgentPanel workspace width={520}/></React.StrictMode>);
  ` },
  bundle:true, write:false, outdir:'test-output', define:{ 'process.env.NODE_ENV':'"development"' },
});
const styles = await buildCss({ logLevel:'error', build:{write:false,rollupOptions:{input:'src/renderer/index.css'}} });
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport:{ width:1280,height:760 } });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => route.request().url()==='http://localhost/'
    ? route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="zh-CN"><body><div id="root" style="height:100vh"></div></body></html>'})
    : route.abort());
  await page.goto('http://localhost/');
  await page.addStyleTag({content:styles.output.find(a => a.fileName.endsWith('.css')).source});
  await page.addStyleTag({content:bundle.outputFiles.find(a => a.path.endsWith('.css')).text});
  await page.addScriptTag({content:bundle.outputFiles.find(a => a.path.endsWith('.js')).text});
  const button = name => page.getByRole('button',{name,exact:true});
  const click = name => button(name).click();
  const draft = page.getByLabel('消息草稿');
  const dialog = page.getByRole('dialog');
  const selectPair = async () => {
    assert.ok(await dialog.getByRole('checkbox',{name:/offline/}).isDisabled());
    await dialog.getByRole('checkbox',{name:/left/}).check();
    await dialog.getByRole('checkbox',{name:/right/}).check();
    assert.ok(await button('授权只读分析（2）').isDisabled());
    await dialog.getByRole('checkbox',{name:/我确认/}).check();
    assert.ok(await dialog.evaluate(d => [d,d.querySelector('.cbui-dialog-body')].every(n => n.scrollWidth<=n.clientWidth)));
    await click('授权只读分析（2）');
    await dialog.waitFor({state:'hidden'});
  };
  await draft.fill('对比订单');
  await click('多连接只读分析');
  await selectPair();
  assert.equal(await draft.inputValue(),'对比订单');
  await draft.press('Enter');
  await dialog.getByText(/PROD.*right/).waitFor();
  assert.doesNotMatch(await dialog.innerText(),/unused|offline/);
  await click('返回编辑');
  assert.equal(await page.evaluate(() => aiTest.runs.length),0);
  await click('预览并发送');
  await click('确认发送');
  await click('[证据 1]');
  assert.equal(await button('[证据 9]').count(),0);
  await page.getByText(/mock-plan/).waitFor();
  assert.deepEqual(await page.evaluate(() => aiTest.authorized[0].targets.map(t => t.connectionId)),['left','right']);
  assert.equal(await page.evaluate(() => aiTest.authorized[0].productionConfirmed),true);
  assert.deepEqual(await page.evaluate(() => Object.keys(aiTest.runs[0]).sort()),['messages','readGrant','runId']);
  assert.equal(await page.evaluate(() => aiTest.runs[0].readGrant),'read-1');
  await click('打开计划语句');
  const tab = await page.evaluate(() => aiTest.state().at(-1));
  assert.equal(tab.connectionId,'right');
  assert.equal(tab.database,'sales');
  assert.equal(tab.initialSql,'EXPLAIN QUERY PLAN SELECT 1');
  await page.evaluate(() => aiTest.reopen());
  await page.evaluate(() => aiTest.reconnect());
  await button('授权已失效，重新授权并新开对话').waitFor();
  await draft.fill('继续分析');
  assert.ok(await button('预览并发送').isDisabled());
  await click('打开计划语句');
  assert.equal(await page.evaluate(() => aiTest.state().length),1);
  assert.deepEqual(await page.evaluate(() => aiTest.released),['read-1']);
  await page.setViewportSize({width:480,height:640});
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await click('任务上下文');
  await click('重新选择并新开对话');
  await dialog.waitFor({state:'visible'});
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
  await click('重新选择并新开对话');
  await selectPair();
  assert.equal(await draft.inputValue(),'');
  assert.equal(await page.getByText(/mock-plan/).count(),0);
  await click('任务上下文');
  await click('撤销授权');
  assert.deepEqual(await page.evaluate(() => aiTest.released),['read-1','read-2']);
  assert.deepEqual(errors,[]);
  console.log('PASS — explicit database selection, PROD consent, preview, target-specific SQL, reconnect, revocation and narrow dark dialog');
} finally {
  await browser.close();
}

import { extname, join } from 'node:path';
import type { CryptoStore } from '../security/cryptoStore';
import { writeFile } from 'node:fs/promises';
import { ScriptHost } from '../plugins/scriptHost';
import { PluginSnapshots } from '../plugins/pluginSnapshots';
import {ToolBindings} from '../plugins/toolBindings';
import type {BindingRef,BindingRequest,BindingRun} from '../../shared/types/toolBindings';
import { SnapshotSources } from '../plugins/snapshotSources';
import type { SnapshotRequest, TaskViewRequest, ToolQueryRequest } from '../../shared/types/pluginSnapshot';
import { ExtensionGrants, identity, fingerprint } from '../plugins/extensionGrants';
import { PluginPanels } from '../plugins/panels';
import {PanelStorage} from '../plugins/panelStorage';
import {toolRevision} from '../../shared/utils/binlogAnalysis';
import { ProtocolHost } from '../plugins/protocolHost';
import { readBounded, requireValid } from '../tools/localToolPackage';
import { catalogLimit } from '../tools/publishers';
import { resolveMembers } from '../plugins/extensionProgram';
import {actionGrant,parseGrant} from '../../shared/utils/pluginActions';
import { supportsGrant, type PluginGrant, type ProtocolProfile, type ScriptRequest } from '../../shared/types/pluginScript';
import {isBrowserService,isWorkspaceService,isClipboardService,isEventService,isFileService,isNetworkService,isPanelService,serviceInfo} from '../../shared/types/localTools';
import { connectorFor, pluginCatalog } from '../../shared/plugins/catalog';
import {PanelEdits} from '../plugins/panelEdits';
import type {ConnectionConfig} from '../../shared/types/connection';
import { app, dialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import type { ConnectionRegistry } from '../drivers/registry';
import { BinlogPlugin } from '../plugins/binlogPlugin';
import { LocalToolStore } from '../tools/localTools';
import { OfficialCatalog } from '../tools/officialCatalog';
import type { LocalTool } from '../../shared/types/localTools';
import type { AppSettings } from '../../shared/types/workspace';
import type { BinlogRequest, BinlogReport, BinlogScanRequest } from '../../shared/types/binlog';
import { redactedBinlogReport } from '../tools/binlogRange';
import { LocalBinlogFiles } from '../tools/localBinlogFiles';

import {CatalogFeed} from '../tools/catalogFeed';
import {catalogAddress} from '../../shared/utils/catalogAddress';

export function registerToolHandlers(window: () => BrowserWindow | null, directory: string, registry: ConnectionRegistry,
  theme: AppSettings['theme'], vault: CryptoStore, schemaOnly: () => boolean = () => true,
  savedConnection?:(id:string)=>ConnectionConfig|undefined) {
  let generation = 0;
  function ensureActive(epoch: number) {
    requireValid(epoch === generation && !!window(), '工作空间已锁定或已切换，请重试');
  }
  const tools = new LocalToolStore(join(directory, 'plugins'));
  let official:OfficialCatalog|undefined;
  function catalog() {
    return official ??= new OfficialCatalog(tools, app.isPackaged
      ? join(process.resourcesPath,'bundled-plugins') : join(app.getAppPath(),'examples','optional'));
  }
  function resetPreview() {
    if(official) official.reset();
    else tools.cancelPreview();
  }
  function handle<A extends unknown[]>(channel: string, fn: (...args: A) => unknown) {
    ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: A) => {
      const owner = window();
      if (!owner || event.sender !== owner.webContents || event.senderFrame !== owner.webContents.mainFrame) {
        throw new Error('此窗口无工具调用权限');
      }
      const epoch = generation;
      const result = fn(...args);
      if (result instanceof Promise) return result.then(value => { ensureActive(epoch); return value; });
      return result;
    });
  }

  const worker=join(__dirname,'sandbox.cjs');
  const grants=new ExtensionGrants(directory);
  const scripts=new ScriptHost(registry,tools,worker,grants);
  async function confirm(owner:BrowserWindow,message:string,detail:string,action:string) {
    const epoch = generation;
    ensureActive(epoch);
    const answer=await dialog.showMessageBox(owner,{
      type:'warning',title:'ConnBase · 插件权限',message,detail,
      buttons:['取消',action],cancelId:0,defaultId:0,noLink:true,
    });
    return generation===epoch && !!window() && answer.response===1 && !owner.isDestroyed();
  }
  const protocols=new ProtocolHost(directory,tools,vault,worker,(peer,hex,tls)=>
    confirm(window()!,'允许向 '+peer.host+' 端口 '+peer.port+' 发送报文？',
      (tls?'TLS 加密连接':'TCP 明文连接')+' · '+(hex.length/2)+' 字节\n'+hex,'发送'),
    (id,count)=>{
      const target=window()?.webContents;
      if (target && !target.isDestroyed()) target.send('protocol:changed',id,count);
    });
  function installed(id:string) {
    const tool=tools.list().find(item=>item.id===id);
    requireValid(tool?.extension && tool.scriptHash,'未找到已安装的扩展');
    return tool;
  }
  function accessTarget(id:string) {
    const tool=tools.list().find(item=>item.id===id);
    requireValid(tool?.scriptHash && (tool.extension || tool.script==='mysql-binlog'),'未找到可管理的插件');
    return tool;
  }
  function available(id:string) {
    const tool=installed(id);
    requireValid(tool.enabled,'插件未启用或已撤销');
    return tool;
  }
  function recheck(tool:LocalTool) {
    requireValid(identity(available(tool.id))===identity(tool),'插件已更换，请重新确认');
    return tools.extensionFiles(tool);
  }
  const bindings=new ToolBindings(registry,scripts,()=>tools.list(),recheck,()=>window()?.webContents.mainFrame,
    (detail,plan,channel)=>channel?confirm(window()!,'允许 '+channel.toUpperCase()+' 调用此连接动作？',detail,'授权此动作')
      :plan?confirm(window()!,'仅本次允许工具获取预计执行计划？',detail,'获取计划')
      :confirm(window()!,'允许工具使用这个连接？',detail,'授权此连接'),schemaOnly);
  scripts.capabilities.attachBindings(bindings);
  const snapshots = new PluginSnapshots(new SnapshotSources(registry, schemaOnly), scripts,
    () => tools.list(), tool => tools.extensionFiles(tool), () => window()?.webContents.mainFrame,
    (detail,query) => confirm(window()!, query?'仅本次允许工具查询以下表数据？':'仅本次允许工具处理此快照？', detail, '授权并运行'));
  registry.onSessionClosed = id => {
    bindings.clear(id);
    snapshots.sources.clear(id);
    snapshots.invalidate();
  };
  const edits=new PanelEdits(id=>{
    const config=savedConnection?.(id);
    if(!config)return;
    const installed=tools.list();
    const driver=connectorFor(pluginCatalog(installed),config);
    const pkg=installed.find(item=>item.id===driver?.id);
    if(!driver?.available || !pkg)return;
    return {config,profile:driver.profile,driverRevision:toolRevision(pkg)};
  });
  handle('extensions:answerPanelEdit',(request:string,answer:import('../../shared/types/pluginScript').EditAnswer)=>
    edits.answer(request,answer));
  const storage=new PanelStorage(directory,vault,grants);
  const panels=new PluginPanels(scripts,id=>{
    const tool=available(id);
    resolveMembers(tool,tools.list());
    return tool;
  },theme,(owner,tool)=>
    confirm(owner,'允许面板启动本机程序？',tool.name+'\n'+grants.executable(tool)+'\n该程序以当前用户权限运行。','运行'),
    storage,grants,{directory,recheck:async tool=>recheck(tool)},edits);
  handle('extensions:panelSuggestions',(token:string)=>panels.ai.suggestions(token));
  handle('extensions:selectSuggestion',(token:string,generation:string,id:string)=>panels.ai.select(token,generation,id));
  handle('extensions:releaseConversation',(id:string)=>panels.ai.release(id));
  registry.onSessionEvent=(action,session)=>panels.events.connection(action,session);
  function invalidate() {
    bindings.invalidate();
    snapshots.tasks.invalidate();
    snapshots.revoke();
    scripts.invalidate();
    protocols.invalidate();
    panels.invalidate();
  }
  const pendingAccess=new Map<string,symbol>();
  function clearAccess(id:string,installedTools:LocalTool[]) {
    registry.plugins.invalidateFiles(id);
    pendingAccess.delete(id);
    grants.clear(id);
    for (const plugin of installedTools) {
      const runtime=plugin.extension?.runtime;
      if (runtime?.type==='pipeline' && runtime.steps.some(step=>step.id===id)) {
        pendingAccess.delete(plugin.id);
        grants.clear(plugin.id);
      }
    }
  }
  function reset(id:string) {
    bindings.clear(undefined,id);
    scripts.cancelPlugin(id);
    clearAccess(id,tools.list());
    invalidate();
  }
  const binlog = new BinlogPlugin(registry,tools);
  const localFiles = new LocalBinlogFiles(() => window()?.webContents.mainFrame);
  function shutdown() {
    sourceRevision++;
    feed.close();
    generation++;
    bindings.clear();
    localFiles.close();
    resetPreview();
    snapshots.revoke();
    snapshots.sources.clear();
    snapshots.tasks.clear();
    pendingAccess.clear(); panels.closeAll(); scripts.cancelAll(); protocols.close(); binlog.cancelAll();
  }
  app.on('before-quit',shutdown);
  app.on('window-all-closed',shutdown);
  handle('extensions:access',(id:string)=>grants.state(accessTarget(id)));
  handle('extensions:setAccess',async (id:string,channel:PluginGrant,enabled:boolean)=>{
    requireValid(typeof enabled==='boolean','授权状态无效');
    const tool=accessTarget(id);
    requireValid(supportsGrant(tool,channel),'该插件不支持此授权');
    if (!enabled) {
      pendingAccess.delete(id);
      grants.grant(tool,channel,false);
      if(channel==='ai' || channel==='ai:conversation' || channel.startsWith('ai:action:'))panels.ai.invalidate();
      if(isEventService(channel)){
        panels.revokeEvent(id,channel);
        return;
      }
      if(channel==='panel:fullscreen')return panels.updateFullscreen(id);
      if(isWorkspaceService(channel))return panels.revokeWorkspace(id,channel);
      if(isFileService(channel))return panels.revokeFiles(id,channel);
      if(isNetworkService(channel))return panels.revokeNetwork(id,channel);
      if(isBrowserService(channel))return panels.revokeBrowser(id,channel);
      if(isClipboardService(channel))return;
      if(channel==='storage:local'){
        panels.closeTool(id);
        return;
      }
      snapshots.revoke();
      scripts.invalidate();
      return;
    }
    if (grants.state(tool)[channel]) return;
    requireValid(!pendingAccess.has(id),'该插件正在等待授权确认');
    const members=resolveMembers(tool,tools.list());
    const pending=Symbol();
    pendingAccess.set(id,pending);
    const verify=()=>{
      requireValid(pendingAccess.get(id)===pending,'授权请求已取消，请重新确认');
      const current=tools.list();
      const plugin=pluginCatalog(current).find(item=>item.id===id);
      requireValid(plugin?.available,plugin?.reason || '插件已停用或卸载');
      for (const item of [tool,...members]) {
        const installedTool=current.find(p=>p.id===item.id);
        requireValid(installedTool && identity(installedTool)===identity(item),'插件或组合依赖已更换，请重新确认');
        if (item.script==='mysql-binlog') tools.scriptSource(item);
        else tools.extensionFiles(item);
      }
    };
    try {
      verify();
      const route=actionGrant(channel)?parseGrant(tool,channel):undefined;
      const lane=actionGrant(channel)?route!.channel:channel;
      const label=isPanelService(lane)?serviceInfo(lane).label:{ai:'ConnBase AI',mcp:'MCP 客户端',cli:'ConnBase CLI'}[lane];
      const detail=route?route.action.label+' · '+route.action.id+'\n'+route.action.description+
        '\n仅授权此动作。'+label+' 可提交符合声明的参数并读取结果，无需逐次确认。':
        isPanelService(channel)?serviceInfo(channel).detail:channel==='ai'
        ? '模型可传入文本，执行结果会返回给当前模型。请先确认模型和插件可信。'
        : '持有本机桥接令牌的调用方可通过此入口传入文本并获取执行结果，无需逐次确认。';
      const scope=tool.script==='mysql-binlog'
        ? '\n插件还可读取桥接允许的 MySQL 连接中指定页的 Binlog 事件元数据，包括库表名、操作和位置。'
        : members.length ? '\n将按顺序调用 '+members.map(p=>p.id+' v'+p.version).join('、')+'。' : '';
      const title=isBrowserService(channel)?'允许插件申请在浏览器打开 '+channel.slice(8)+'？':
        isNetworkService(channel)?'允许插件申请'+label+'？':isEventService(channel)?'允许此插件订阅'+label+'？':
        isWorkspaceService(channel)?'允许插件申请「'+label+'」权限？':
        isClipboardService(channel) || isFileService(channel)?'允许此插件申请'+label+'？':
        channel==='storage:local'?'允许插件在本机保存面板设置？':'允许 '+label+' 调用此插件？';
      const notice=isEventService(channel)?'\n授权范围为本工作区所有连接。面板打开期间可在后台接收，关闭即停止。':'';
      if (!await confirm(window()!,title,
        tool.name+' · '+tool.id+' v'+tool.version+'\n'+detail+scope+notice,'确认授权')) return;
      verify();
      grants.grant(tool,channel,true);
      if(channel.startsWith('ai:action:'))panels.ai.invalidate();
      if(channel==='panel:fullscreen')panels.updateFullscreen(id);
      if(!isPanelService(channel))snapshots.revoke();
    } finally {
      if (pendingAccess.get(id)===pending) pendingAccess.delete(id);
    }
  });
  handle('extensions:bind',async (id:string)=>{
    const epoch = generation;
    const tool=available(id);
    requireValid(tool.extension?.runtime.type==='stdio','此插件不需要本机程序');
    recheck(tool);
    ensureActive(epoch);
    const choice=await dialog.showOpenDialog(window()!,{
      title:'选择受信任的本机程序',properties:['openFile'],
      filters:process.platform==='win32'?[{name:'可执行程序',extensions:['exe']}]:[],
    });
    if (choice.canceled || !choice.filePaths[0]) return;
    ensureActive(epoch);
    const program=fingerprint(choice.filePaths[0]);
    if (!await confirm(window()!,'允许 '+tool.name+' 使用此程序？',
      '程序不在沙箱内，以当前用户权限运行，可读写文件和访问网络。请核对来源。\n'+program.path+'\nSHA-256 '+program.sha256,'信任并绑定')) return;
    recheck(tool);
    ensureActive(epoch);
    scripts.cancelPlugin(id);
    grants.bind(tool,program);
  });
  handle('extensions:unbind',(id:string)=>{
    requireValid(installed(id).extension?.runtime.type==='stdio','此插件没有可解除的绑定');
    grants.clear(id); scripts.cancelPlugin(id);
  });
  handle('extensions:mountPanel',async(id:string,revision:string,entry?:unknown)=>{
    const epoch=generation;
    const owner=window()!,frame=owner.webContents.mainFrame;
    const tool=available(id);
    requireValid(tool.extension?.ui && toolRevision(tool)===revision,'请重新打开当前版本的插件面板');
    const {panel,assets}=await recheck(tool);
    ensureActive(epoch);
    requireValid(panel && window()===owner && owner.webContents.mainFrame===frame,'插件或窗口已更换');
    return panels.mount(owner,tool,panel,entry,assets);
  });
  handle('extensions:placePanel',(token:string,bounds:unknown)=>panels.place(window()!,token,bounds));
  handle('extensions:focusPanel',(token:string)=>panels.focus(window()!,token));
  handle('extensions:releasePanel',(token:string)=>panels.release(window()!,token));
  handle('extensions:panel',async (id:string)=>{
    const epoch = generation;
    const tool=available(id);
    const {panel,assets}=await recheck(tool);
    ensureActive(epoch);
    requireValid(panel,'此插件没有自定义界面');
    await panels.open(window()!,tool,panel,assets);
  });
  handle('protocol:list',(id:string)=>protocols.list(id));
  handle('protocol:count',()=>protocols.count());
  handle('protocol:save',(config:Omit<ProtocolProfile,'id'|'connected'>)=>protocols.save(config));
  handle('protocol:connect',(id:string)=>protocols.connect(id));
  handle('protocol:disconnect',(id:string)=>protocols.disconnect(id));
  handle('protocol:delete',(id:string)=>protocols.remove(id));
  handle('protocol:send',(id:string,text:string,requestId:string)=>protocols.send(id,text,requestId));
  handle('plugins:previewTask',(request:TaskViewRequest)=>snapshots.previewTask(request));
  handle('plugins:forgetTask',(source:string)=>{
    snapshots.tasks.forget(source);
    snapshots.invalidate();
  });
  handle('plugins:previewSnapshot', (request: SnapshotRequest) => snapshots.preview(request));
  handle('plugins:previewToolQuery', (request: ToolQueryRequest) => snapshots.previewQuery(request));
  handle('plugins:runSnapshot', (token: string) => snapshots.run(token));
  handle('plugins:revokeSnapshot', (token: string) => snapshots.revoke(token));
  handle('plugins:listBindings',(tool:BindingRef)=>bindings.list(tool));
  handle('plugins:listBoundActions',(tool:BindingRef)=>bindings.listActions(tool));
  handle('plugins:grantBoundAction',(request:import('../../shared/types/toolBindings').BindingActionRequest)=>bindings.publish(request));
  handle('plugins:revokeBoundAction',(target:string)=>bindings.unpublish(target));
  handle('plugins:listConnectionBindings',(id:string)=>bindings.forConnection(id));
  handle('plugins:grantBinding',(request:BindingRequest)=>bindings.grant(request));
  handle('plugins:revokeBinding',(token:string)=>{
    bindings.revoke(token);
    snapshots.invalidate();
  });
  handle('plugins:runBound',async(request:BindingRun)=>{
    const result=await bindings.run(request);
    const {tool,tokens}=request;
    const taskSource=snapshots.tasks.capture(tool,result,()=>{
      const live=bindings.list(tool);
      requireValid(tokens.every(t=>live.some(g=>g.token===t)),'来源工具授权已撤销');
    });
    return {result,taskSource};
  });
  handle('plugins:run',async(request:ScriptRequest)=>{
    const target=window()!.webContents;
    const response=await scripts.run(request,undefined,undefined,percent=>{
      if(target.isDestroyed() || window()?.webContents!==target)scripts.cancel(request.requestId);
      else target.send('plugins:progress',{requestId:request.requestId,percent});
    });
    const connection=request.binlog?.connectionId;
    const session=connection && registry.getSession(connection);
    const taskSource=snapshots.tasks.capture(request,response.result,()=>{
      if(connection)requireValid(registry.getSession(connection)===session,'来源连接已断开');
    });
    return {...response,taskSource};
  });
  handle('plugins:cancel',(id: string)=>{ bindings.cancel(id);scripts.cancel(id); protocols.cancel(id); });
  registry.plugins.attach(tools);
  handle('tools:list', () => {feed.start();return tools.list();});
  handle('tools:official', () => catalog().list());
  handle('tools:previewOfficial', (id:string,source:string) => catalog().preview(id,source));
  handle('tools:cancelPreview', resetPreview);
  handle('tools:verifyPackage',(id:string,version:string)=>tools.verifyPackage(id,version));
  function applyCatalog(bytes:Buffer,preview=tools.previewPublisherCatalog(bytes)){
    const installedTools=tools.applyPublisherCatalog(bytes);
    // The signed decision is durable here. A read-only grant file must not
    // stop revocation of the other affected tools or hide the new policy.
    let cleanupFailed=false;
    if(preview.blocked.length){
      invalidate();
      for(const id of preview.blocked){
        bindings.clear(undefined,id);
        scripts.cancelPlugin(id);
        try{clearAccess(id,installedTools);}catch{cleanupFailed=true;}
      }
      panels.events.plugin('disabled');
    }
    return cleanupFailed?{...preview,cleanupFailed}:preview;
  }

  let sourceRevision=0;
  const feed=new CatalogFeed(directory,vault,bytes=>{
    requireValid(!!window(),'请先解锁工作台。');
    if(tools.publisherCurrent(bytes))return;
    return applyCatalog(bytes);
  },(state,applied)=>{
    const target=window()?.webContents;
    if(target && !target.isDestroyed())target.send('tools:catalogFeedChanged',state,applied);
  });
  handle('tools:publisherFeed',()=>{
    feed.start();
    return feed.state();
  });
  handle('tools:setPublisherFeed',async(value:unknown)=>{
    feed.start();
    const revision=++sourceRevision;
    if(value===null){
      feed.disable();
      return feed.state();
    }
    const url=catalogAddress(value);
    requireValid(!!url,'请使用不含账号、参数或片段的 HTTPS .cbtrust 直链。');
    const owner=window()!;
    if(!await confirm(owner,'允许自动更新第三方发行目录？',
      '每次解锁后和使用期间每 6 小时从以下地址匿名读取签名文件\n'+url+
      '\n\n仅接受桌面端信任的发行签名。新目录会立即停用已撤销的插件并清除授权，撤销记录不能回退。不会安装或更新插件包。',
      '验证并订阅'))return null;
    requireValid(revision===sourceRevision && owner===window(),'订阅设置已改变，请重新确认。');
    await feed.refresh(url);
    return feed.state();
  });
  handle('tools:checkCatalog',async()=>{
    feed.start();
    await feed.refresh();
    return feed.state();
  });
  handle('tools:publisherStatus',()=>tools.publisherStatus());
  handle('tools:importCatalog',async()=>{
    const epoch=generation,owner=window()!;
    const selected=await dialog.showOpenDialog(owner,{
      title:'导入发行目录',properties:['openFile'],filters:[{name:'已签名的发行目录',extensions:['cbtrust']}],
    });
    const path=selected.filePaths[0];
    if(selected.canceled || !path)return null;
    ensureActive(epoch);
    requireValid(extname(path).toLowerCase()==='.cbtrust','请选择 .cbtrust 发行目录');
    const bytes=await readBounded(path,catalogLimit);
    ensureActive(epoch);
    const preview=tools.previewPublisherCatalog(bytes);
    const {serial,releases,revokedKeys,revokedVersions,blocked}=preview;
    const affected=blocked.length?'\n将停用 '+blocked.length+' 个插件并清除授权\n'+
      blocked.slice(0,6).join('\n')+(blocked.length>6?'\n…':''):'\n没有需要停用的插件。';
    if(!await confirm(owner,'导入第 '+serial+' 期发行目录？',
      '发行签名有效。累计审核 '+releases+' 个版本，撤销 '+revokedVersions+' 个版本、'+revokedKeys+' 把密钥。'+
      affected+'\n已导入的撤销记录不能回退。','导入目录'))return null;
    ensureActive(epoch);
    requireValid(JSON.stringify(tools.previewPublisherCatalog(bytes))===JSON.stringify(preview),
      '已安装的插件发生变化，请重新核对发行目录');
    return applyCatalog(bytes,preview);
  });
  handle('tools:preview', async () => {
    resetPreview();
    const epoch=generation;
    // Keep the path in the main process. Installation can only consume the reviewed snapshot.
    const result = await dialog.showOpenDialog(window()!, {
      title: '导入本地插件',
      properties: ['openFile'],
      filters: [{ name: 'ConnBase 插件包或清单', extensions: ['cbp', 'json'] }],
    });
    ensureActive(epoch);
    return result.canceled || !result.filePaths[0] ? null : tools.preview(result.filePaths[0]);
  });
  handle('tools:install', (token: string) => {
    const pending = tools.pendingPlugin(token);
    requireValid(pending, '预览已失效，请重新选择工具包');
    registry.requireIdle(pending.id);
    protocols.requireIdle(pending.id);
    const rows = tools.install(token);
    reset(pending.id);
    panels.events.plugin('installed');
    return rows;
  });
  handle('tools:setEnabled', (id: string, enabled: boolean) => {
    if (typeof enabled !== 'boolean') throw new Error('插件状态无效');
    if (!enabled) { registry.requireIdle(id); protocols.requireIdle(id); }
    tools.setEnabled(id, enabled);
    if (!enabled) reset(id);
    else invalidate();
    panels.events.plugin(enabled?'enabled':'disabled');
    return tools.list();
  });
  handle('tools:uninstall', (id: string) => {
    registry.requireIdle(id);
    protocols.requireIdle(id);
    tools.uninstall(id);
    reset(id);
    panels.events.plugin('removed');
    return tools.list();
  });
  handle('binlog:check', (id: string, ref: Pick<LocalTool,'id'|'version'>) => binlog.check(id,ref));
  handle('binlog:read', (request: BinlogRequest, ref: Pick<LocalTool, 'id' | 'version'>) =>
    binlog.read(request, ref));
  handle('binlog:scan', (request:BinlogScanRequest, ref:Pick<LocalTool,'id'|'version'>) => {
    const target = window()!.webContents;
    return binlog.scan(request,ref,progress=>{
      if (target.isDestroyed() || window()?.webContents !== target) binlog.cancel(progress.requestId);
      else target.send('binlog:progress',progress);
    });
  });
  handle('binlog:cancel', (id:string) => binlog.cancel(id));
  handle('binlog:localCancel', (id: string) => localFiles.cancel(id));
  handle('binlog:localClose', (token: string) => localFiles.close(token));
  handle('binlog:localPage', (id: string, token: string, firstRow: number) => localFiles.page(id, token, firstRow));
  handle('binlog:localExport', (token: string) => localFiles.export(token, async () => {
    const selected = await dialog.showSaveDialog(window()!, {
      title: '导出全文件脱敏事务摘要', defaultPath: 'binlog-transactions.json',
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    return selected.canceled ? undefined : selected.filePath;
  }));
  handle('binlog:local', async (id: string, ...args: unknown[]) => {
    requireValid(args.length === 0, '无效的本地日志请求');
    return localFiles.open(id, async () => {
      const selected = await dialog.showOpenDialog(window()!, {
        title: '选择已轮换的 MySQL 8 原始 Binlog · 只读预览', properties: ['openFile', 'dontAddToRecent'],
      });
      return selected.canceled ? undefined : selected.filePaths[0];
    });
  });
  handle('binlog:export', async (report:BinlogReport) => {
    const epoch = generation;
    const json = redactedBinlogReport(report);
    const selected = await dialog.showSaveDialog(window()!, {
      title:'导出脱敏 Binlog 摘要', defaultPath:'binlog-summary.json',
      filters:[{name:'JSON',extensions:['json']}],
    });
    if (selected.canceled || !selected.filePath) return false;
    ensureActive(epoch);
    if (!/\.json$/i.test(selected.filePath)) throw new Error('请将摘要保存为 JSON 文件。');
    await writeFile(selected.filePath,json,{encoding:'utf8',mode:0o600});
    return true;
  });
  return { storage,listForSync:()=>tools.list(),scripts, panels, snapshots, shutdown, onPrivacyChanged:()=>bindings.privacyChanged() };
}

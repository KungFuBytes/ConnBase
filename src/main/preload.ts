import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import type { AgentStreamEvent } from '../shared/types/agent';
import { workbenchCommands, toolCommands } from '@workbench/preload';
import type { NexusApi } from '../shared/types/ipc';

let lastActivity = 0;
function reportActivity(event: Event) {
  if (!event.isTrusted || Date.now() - lastActivity < 1000) return;
  lastActivity = Date.now();
  ipcRenderer.send('security:activity');
}
for (const name of ['pointerdown', 'pointermove', 'wheel', 'keydown']) {
  window.addEventListener(name, reportActivity, { passive: true, capture: true });
}

const api: NexusApi = {
  diagnostics: {
    state: () => ipcRenderer.invoke('diagnostics:state'),
    configure: enabled => ipcRenderer.invoke('diagnostics:configure', enabled),
    retry: () => ipcRenderer.invoke('diagnostics:retry'),
    renderer: code => { void ipcRenderer.invoke('diagnostics:renderer', code).catch(() => {}); },
    subscribe: listener => {
      const receive = (_: IpcRendererEvent, state: import('../shared/types/diagnostics').DiagnosticState) => listener(state);
      ipcRenderer.on('diagnostics:changed', receive);
      return () => { ipcRenderer.removeListener('diagnostics:changed', receive); };
    },
  },
  updates: {
    state: () => ipcRenderer.invoke('updates:state'),
    configure: value => ipcRenderer.invoke('updates:configure', value),
    check: () => ipcRenderer.invoke('updates:check'),
    download: () => ipcRenderer.invoke('updates:download'),
    cancel: () => ipcRenderer.invoke('updates:cancel'),
    install: () => ipcRenderer.invoke('updates:install'),
    subscribe: listener => {
      const receive = (_: IpcRendererEvent, state: import('../shared/types/updates').UpdateState) => listener(state);
      ipcRenderer.on('updates:changed', receive);
      return () => { ipcRenderer.removeListener('updates:changed', receive); };
    },
  },
  security: {
    status: () => ipcRenderer.invoke('security:status'),
    unlock: password => ipcRenderer.invoke('security:unlock', password),
    configure: (current, next, idleMinutes, confirmProduction) =>
      ipcRenderer.invoke('security:configure', current, next, idleMinutes, confirmProduction),
    lock: () => ipcRenderer.invoke('security:lock'),
    clearCredentials: password => ipcRenderer.invoke('security:clearCredentials', password),
  },
  plugins: {
    previewTask: request => ipcRenderer.invoke('plugins:previewTask',request),
    forgetTask: source => ipcRenderer.invoke('plugins:forgetTask',source),
    previewSnapshot: request => ipcRenderer.invoke('plugins:previewSnapshot', request),
    previewToolQuery: request => ipcRenderer.invoke('plugins:previewToolQuery', request),
    runSnapshot: token => ipcRenderer.invoke('plugins:runSnapshot', token),
    revokeSnapshot: token => ipcRenderer.invoke('plugins:revokeSnapshot', token),
    listBindings: tool => ipcRenderer.invoke('plugins:listBindings',tool),
    listBoundActions: tool => ipcRenderer.invoke('plugins:listBoundActions',tool),
    grantBoundAction: request => ipcRenderer.invoke('plugins:grantBoundAction',request),
    revokeBoundAction: target => ipcRenderer.invoke('plugins:revokeBoundAction',target),
    listConnectionBindings: id => ipcRenderer.invoke('plugins:listConnectionBindings',id),
    grantBinding: request => ipcRenderer.invoke('plugins:grantBinding',request),
    revokeBinding: token => ipcRenderer.invoke('plugins:revokeBinding',token),
    runBound: request => ipcRenderer.invoke('plugins:runBound',request),
    getAccess: id=>ipcRenderer.invoke('extensions:access',id),
    setAccess:(id,channel,enabled)=>ipcRenderer.invoke('extensions:setAccess',id,channel,enabled),
    bindProgram:id=>ipcRenderer.invoke('extensions:bind',id),
    unbindProgram:id=>ipcRenderer.invoke('extensions:unbind',id),
    openPanel:id=>ipcRenderer.invoke('extensions:panel',id),
    mountPanel:(id,revision,entry)=>ipcRenderer.invoke('extensions:mountPanel',id,revision,entry),
    placePanel:(token,bounds)=>ipcRenderer.invoke('extensions:placePanel',token,bounds),
    focusPanel:token=>ipcRenderer.invoke('extensions:focusPanel',token),
    releasePanel:token=>ipcRenderer.invoke('extensions:releasePanel',token),
    panelSuggestions:token=>ipcRenderer.invoke('extensions:panelSuggestions',token),
    selectSuggestion:(token,generation,id)=>ipcRenderer.invoke('extensions:selectSuggestion',token,generation,id),
    releaseConversation:id=>ipcRenderer.invoke('extensions:releaseConversation',id),
    onPanelAi:listener=>{
      const handler=(_event:IpcRendererEvent,message:import('../shared/types/pluginScript').PanelAiEvent)=>listener(message);
      ipcRenderer.on('extensions:panelAi',handler);
      return ()=>{ipcRenderer.removeListener('extensions:panelAi',handler);};
    },
    onPanelEdit:listener=>{
      const handler=(_event:IpcRendererEvent,message:import('../shared/types/pluginScript').EditMessage)=>listener(message);
      ipcRenderer.on('extensions:panelEdit',handler);
      return ()=>{ipcRenderer.removeListener('extensions:panelEdit',handler);};
    },
    answerPanelEdit:(request,answer)=>ipcRenderer.invoke('extensions:answerPanelEdit',request,answer),
    onPanelRoute:listener=>{
      const handler=(_event:IpcRendererEvent,route:import('../shared/types/pluginScript').PanelRoute)=>listener(route);
      ipcRenderer.on('extensions:panelRoute',handler);
      return ()=>{ipcRenderer.removeListener('extensions:panelRoute',handler);};
    },
    onPanelAction:listener=>{
      const handler=(_event:IpcRendererEvent,token:string,action:import('../shared/types/pluginScript').PanelAction)=>
        listener(token,action);
      ipcRenderer.on('extensions:panelAction',handler);
      return ()=>{ipcRenderer.removeListener('extensions:panelAction',handler);};
    },
    protocolList:id=>ipcRenderer.invoke('protocol:list',id),
    protocolCount:()=>ipcRenderer.invoke('protocol:count'),
    onProtocolChange:listener=>{
      const handler=(_event:IpcRendererEvent,id:string,count:number)=>listener(id,count);
      ipcRenderer.on('protocol:changed',handler);
      return ()=>{ipcRenderer.removeListener('protocol:changed',handler);};
    },
    protocolSave:config=>ipcRenderer.invoke('protocol:save',config),
    protocolConnect:id=>ipcRenderer.invoke('protocol:connect',id),
    protocolDisconnect:id=>ipcRenderer.invoke('protocol:disconnect',id),
    protocolDelete:id=>ipcRenderer.invoke('protocol:delete',id),
    protocolSend:(id,text,requestId)=>ipcRenderer.invoke('protocol:send',id,text,requestId),
    run: request => ipcRenderer.invoke('plugins:run', request),
    onProgress: listener => {
      const handler = (_event:IpcRendererEvent, value:{requestId:string;percent:number}) => listener(value);
      ipcRenderer.on('plugins:progress',handler);
      return () => { ipcRenderer.removeListener('plugins:progress',handler); };
    },
    cancel: requestId => ipcRenderer.invoke('plugins:cancel', requestId),
  },
  tools: {
    list: () => ipcRenderer.invoke('tools:list'),
    verifyPackage: (id, version) => ipcRenderer.invoke('tools:verifyPackage',id,version),
    publisherStatus: () => ipcRenderer.invoke('tools:publisherStatus'),
    importCatalog: () => ipcRenderer.invoke('tools:importCatalog'),
    publisherFeed:()=>ipcRenderer.invoke('tools:publisherFeed'),
    setPublisherFeed:url=>ipcRenderer.invoke('tools:setPublisherFeed',url),
    checkCatalog:()=>ipcRenderer.invoke('tools:checkCatalog'),
    onCatalogFeed:listener=>{
      const handler=(_event:Electron.IpcRendererEvent,...args:Parameters<typeof listener>)=>listener(...args);
      ipcRenderer.on('tools:catalogFeedChanged',handler);
      return ()=>ipcRenderer.removeListener('tools:catalogFeedChanged',handler);
    },
    preview: () => ipcRenderer.invoke('tools:preview'),
    official: () => ipcRenderer.invoke('tools:official'),
    previewOfficial: (id,source) => ipcRenderer.invoke('tools:previewOfficial',id,source),
    cancelPreview: () => ipcRenderer.invoke('tools:cancelPreview'),
    install: (token) => ipcRenderer.invoke('tools:install', token),
    setEnabled: (id, enabled) => ipcRenderer.invoke('tools:setEnabled', id, enabled),
    uninstall: (id) => ipcRenderer.invoke('tools:uninstall', id),
    ...toolCommands,
  },
  window: {
    minimize: () => ipcRenderer.invoke('window:minimize'),
    maximizeToggle: () => ipcRenderer.invoke('window:maximizeToggle'),
    close: () => ipcRenderer.invoke('window:close'),
    reportGridDrafts: pending => ipcRenderer.send('window:gridDrafts', pending),
    onReviewGridDrafts: listener => {
      const review = (_event: IpcRendererEvent, target: 'window' | 'reload') => listener(target);
      ipcRenderer.on('window:reviewGridDrafts', review);
      return () => { ipcRenderer.removeListener('window:reviewGridDrafts', review); };
    },
    isMaximized: () => ipcRenderer.invoke('window:isMaximized'),
    pickFile: (options) => ipcRenderer.invoke('window:pickFile', options),
    getPathForFile: (file: File) => webUtils.getPathForFile(file),
    saveFeedback: text=>ipcRenderer.invoke('window:feedback',text),
    getSystemEnv: () => ipcRenderer.invoke('window:getSystemEnv'),
  },
  connections: {
    lanAddresses:()=>ipcRenderer.invoke('conn:lanAddresses'),
    networkProfiles:()=>ipcRenderer.invoke('conn:networkProfiles'),
    saveNetworkProfile:draft=>ipcRenderer.invoke('conn:saveNetworkProfile',draft),
    deleteNetworkProfile:ref=>ipcRenderer.invoke('conn:deleteNetworkProfile',ref),
    probeNetwork:(id,request)=>ipcRenderer.invoke('conn:probeNetwork',id,request),
    cancelNetwork:id=>ipcRenderer.invoke('conn:cancelNetwork',id),
    duplicate: id => ipcRenderer.invoke('conn:duplicate', id),
    list: () => ipcRenderer.invoke('conn:list'),
    save: (config, groupName, draftId) => ipcRenderer.invoke('conn:save', config, groupName, draftId),
    delete: (id) => ipcRenderer.invoke('conn:delete', id),
    saveGroup: (group) => ipcRenderer.invoke('conn:saveGroup', group),
    deleteGroup: (id) => ipcRenderer.invoke('conn:deleteGroup', id),
    test: (config,requestId,draftId) => ipcRenderer.invoke('conn:test', config,requestId,draftId),
    cancelTest: id => ipcRenderer.invoke('conn:cancelTest',id),
    formAction: (config,request) => ipcRenderer.invoke('conn:formAction',config,request),
    cancelFormAction: id => ipcRenderer.invoke('conn:cancelFormAction',id),
    answer:(id,value)=>ipcRenderer.invoke('conn:answer',id,value),
    onQuestion:(ask,close)=>{
      const show=(_e:IpcRendererEvent,q:Parameters<typeof ask>[0])=>ask(q);
      const hide=(_e:IpcRendererEvent,id:string)=>close(id);
      ipcRenderer.on('conn:question',show);
      ipcRenderer.on('conn:questionClosed',hide);
      return ()=>{
        ipcRenderer.removeListener('conn:question',show);
        ipcRenderer.removeListener('conn:questionClosed',hide);
      };
    },
    onTestProgress: listener => {
      const handler=(_e:IpcRendererEvent,...args:Parameters<typeof listener>)=>listener(...args);
      ipcRenderer.on('conn:progress',handler);
      return ()=>{ipcRenderer.removeListener('conn:progress',handler);};
    },
    onTunnelLost: listener => {
      const handler=(_e:IpcRendererEvent,...args:Parameters<typeof listener>)=>listener(...args);
      ipcRenderer.on('conn:tunnelLost',handler);
      return ()=>{ipcRenderer.removeListener('conn:tunnelLost',handler);};
    },
    connect: (id) => ipcRenderer.invoke('conn:connect', id),
    disconnect: (id) => ipcRenderer.invoke('conn:disconnect', id),
    getStatuses: () => ipcRenderer.invoke('conn:getStatuses'),
    exportConfigs: () => ipcRenderer.invoke('conn:exportConfigs'),
    importConfigs: () => ipcRenderer.invoke('conn:importConfigs'),
  },
  ...workbenchCommands,
  virtualFiles: {
    open: scope=>ipcRenderer.invoke('virtual:open',scope),
    command: (token,command)=>ipcRenderer.invoke('virtual:command',token,command),
    cancel:(token,id)=>ipcRenderer.invoke('virtual:cancel',token,id),
    onProgress:listener=>{
      const handler=(_event:Electron.IpcRendererEvent,...args:Parameters<typeof listener>)=>listener(...args);
      ipcRenderer.on('virtual:progress',handler);
      return ()=>ipcRenderer.removeListener('virtual:progress',handler);
    },
    close: requestId=>ipcRenderer.invoke('virtual:close',requestId),
  },
  workspace: {
    syncCatalog: () => ipcRenderer.invoke('workspace:syncCatalog'),
    syncPreview: (request,reviewId) => ipcRenderer.invoke('workspace:syncPreview', request,reviewId),
    syncApply: (request,id) => ipcRenderer.invoke('workspace:syncApply', request,id),
    syncDavProfiles: () => ipcRenderer.invoke('workspace:syncDavProfiles'),
    syncSaveDav: d => ipcRenderer.invoke('workspace:syncSaveDav',d),
    syncForgetDav: id => ipcRenderer.invoke('workspace:syncForgetDav',id),
    syncS3Profiles: () => ipcRenderer.invoke('workspace:syncS3Profiles'),
    syncTestS3: (destination,save) => ipcRenderer.invoke('workspace:syncTestS3', destination,save),
    syncForgetS3: id => ipcRenderer.invoke('workspace:syncForgetS3',id),
    syncProfiles: ()=>ipcRenderer.invoke('workspace:syncProfiles'),
    syncForget: ref=>ipcRenderer.invoke('workspace:syncForget',ref),
    syncCancel: () => ipcRenderer.invoke('workspace:syncCancel'),
    syncStatus: () => ipcRenderer.invoke('workspace:syncStatus'),
    syncCheck: id => ipcRenderer.invoke('workspace:syncCheck',id),
    syncRemove: id => ipcRenderer.invoke('workspace:syncRemove',id),
    onSyncChanged: listener => {
      const handler=()=>listener();
      ipcRenderer.on('workspace:syncChanged',handler);
      return ()=>{ipcRenderer.removeListener('workspace:syncChanged',handler);};
    },
    getHistory: () => ipcRenderer.invoke('workspace:getHistory'),
    addHistory: (entry) => ipcRenderer.invoke('workspace:addHistory', entry),
    clearHistory: () => ipcRenderer.invoke('workspace:clearHistory'),
    getSnippets: () => ipcRenderer.invoke('workspace:getSnippets'),
    saveSnippet: (snippet) => ipcRenderer.invoke('workspace:saveSnippet', snippet),
    deleteSnippet: (id) => ipcRenderer.invoke('workspace:deleteSnippet', id),
    getSettings: () => ipcRenderer.invoke('workspace:getSettings'),
    saveSettings: (settings) => ipcRenderer.invoke('workspace:saveSettings', settings),
  },
  agent: {
    getConfig: () => ipcRenderer.invoke('agent:getConfig'),
    saveConfig: (patch) => ipcRenderer.invoke('agent:saveConfig', patch),
    saveProfile: (profile) => ipcRenderer.invoke('agent:saveProfile', profile),
    deleteProfile: (profileId) => ipcRenderer.invoke('agent:deleteProfile', profileId),
    testProfile: (profile) => ipcRenderer.invoke('agent:testProfile', profile),
    authorizeTargets: (scope) => ipcRenderer.invoke('agent:authorizeTargets', scope),
    releaseTargets: (grant) => ipcRenderer.invoke('agent:releaseTargets', grant),
    run: (req) => ipcRenderer.invoke('agent:run', req),
    abort: (runId) => ipcRenderer.invoke('agent:abort', runId),
    resolveApproval: (approvalId, approved, editedArgs) =>
      ipcRenderer.invoke('agent:resolveApproval', approvalId, approved, editedArgs),
    getAuditLogs: () => ipcRenderer.invoke('agent:getAuditLogs'),
    clearAuditLogs: () => ipcRenderer.invoke('agent:clearAuditLogs'),
    onStream: (listener) => {
      const wrapped = (_e: IpcRendererEvent, ev: AgentStreamEvent) => listener(ev);
      ipcRenderer.on('agent:stream', wrapped);
      return () => ipcRenderer.removeListener('agent:stream', wrapped);
    },
  },
  mcp: {
    getStatus: () => ipcRenderer.invoke('mcp:getStatus'),
    updateConfig: (patch) => ipcRenderer.invoke('mcp:updateConfig', patch),
    changeClient: change => ipcRenderer.invoke('mcp:changeClient',change),
    regenerateCliToken: () => ipcRenderer.invoke('mcp:regenerateCliToken'),
  },
};

contextBridge.exposeInMainWorld('nexusApi', api);

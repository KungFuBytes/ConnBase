import {describe,expect,it} from 'vitest';
import {issueClient,matchClient,allowedTool,validClients,allowsConnection,pluginDiscovery} from '../src/main/mcp/clientPolicy';

describe('MCP client policy',()=>{
  const policy={name:'Editor',connections:['one'],tools:['list_connections','plugin:demo.mask:*'],discovery:'auto'};
  it('issues independent credentials, stores only a fingerprint and rejects malformed or recycled identities',()=>{
    const a=issueClient(structuredClone(policy)),b=issueClient({...structuredClone(policy),name:'Terminal'});
    expect(a.token).not.toEqual(b.token);
    const clients=[a.record,b.record];
    expect(JSON.stringify(clients)).not.toContain(a.token);
    expect(matchClient(clients,a.token)).toEqual(a.record);
    expect(matchClient(clients,a.record.fingerprint)).toBeUndefined();
    expect(matchClient(clients,'')).toBeUndefined();
    expect(validClients(clients)).toBe(true);
    for(const patch of [{name:a.record.name.toLowerCase()},{id:a.record.id},{fingerprint:a.record.fingerprint},
      {token:a.token},{tools:['*']},{tools:['plugin:*tail']},{tools:['plugin:demo.:*']},
      {connections:['*','one']},{connections:['one','one']},{discovery:'default'}]){
      expect(validClients([a.record,{...b.record,...patch}])).toBe(false);
    }
  });
  it('recognizes only exact names, whole plugin ids and explicit tool groups, and scopes connections independently',()=>{
    const {record}=issueClient(structuredClone(policy));
    expect(allowsConnection(record,'one')).toBe(true);
    expect(allowsConnection(record,'two')).toBe(false);
    expect(allowedTool(record,'list_connections')).toBe(true);
    expect(allowedTool(record,'sql_readonly_query')).toBe(false);
    expect(allowedTool(record,'cb_one','demo.mask')).toBe(true);
    expect(allowedTool(record,'cb_one','demo.masked')).toBe(false);
    expect(allowedTool({...record,tools:['cb_one']},'cb_one','demo.other')).toBe(true);
    expect(allowedTool({...record,tools:['builtin:*']},'cb_one','demo.mask')).toBe(false);
    expect(allowedTool({...record,tools:['plugin:*']},'sql_readonly_query')).toBe(false);
    expect(allowedTool({...record,tools:[]},'list_connections')).toBe(false);
    expect(allowsConnection({...record,connections:[]},'one')).toBe(false);
    expect(allowsConnection({...record,connections:['*']},'two')).toBe(true);
    expect(pluginDiscovery('auto',40)).toEqual({flat:true,lazy:false});
    expect(pluginDiscovery('auto',41)).toEqual({flat:false,lazy:true});
    expect(pluginDiscovery('both',1)).toEqual({flat:true,lazy:true});
    expect(pluginDiscovery('lazy',0)).toEqual({flat:false,lazy:false});
  });
});

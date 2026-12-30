import {pluginTerms} from '../src/shared/plugins/labels';
import {readFileSync} from 'node:fs';
import {expect,it} from 'vitest';
import {parsePublishManifest} from '../src/main/tools/localTools';

const base=JSON.parse(readFileSync('plugins/connectors/mysql/manifest.json','utf8'));
const parse=(filesystems:unknown,kind='filesystem')=>{
  const manifest=structuredClone(base);
  manifest.id='example.vault';
  Object.assign(manifest.extension.runtime,{driver:'vault',profile:{
    kind,transport:'tcp',accentColor:'#118833',capabilities:[],...(filesystems===undefined?{}:{filesystems})
  }});
  return parsePublishManifest(manifest,Buffer.from('x'),undefined,'1'.repeat(64)).connector!.profile;
};
const data={scope:'connection',id:'demo.data',label:'资料',rootUri:'demo://vault/work-1/',capabilities:['read']};
const more={...data,id:'demo.notes',capabilities:['read','write','mkdir','rename','delete']};
it('allows dedicated storage and extra providers on a connector without database capabilities',()=>{
  expect(parse([data,more]).filesystems).toEqual([data,more]);
  expect(parse([{...data,capabilities:['read','download']}, {...more,capabilities:[...more.capabilities,'upload','download']}])
    .filesystems?.[1].capabilities).toContain('upload');
  const terms=pluginTerms({connector:{driver:'vault',defaultPort:8426,profile:parse([data,more])}});
  expect(terms).toEqual(expect.arrayContaining(['文件服务',data.label,more.id]));
  expect(parse([data],'sql').filesystems).toEqual([data]);
  expect(parse(undefined,'sql').filesystems).toBeUndefined();
  const independent={...data,id:'docs',scope:'standalone'};
  expect(parse([independent,more]).filesystems).toHaveLength(2);
  expect(()=>parse([independent])).toThrow();
  expect(()=>parse([{...data,scope:undefined}])).toThrow();
  expect(()=>parse([{...data,scope:'global'}])).toThrow();
});
it('requires bounded providers, exact capability names, unique identities and current schema',()=>{
  for(const value of [null,undefined,[],{},[data,data],[data,{...more,id:data.id}],Array.from({length:9},(_,i)=>({...data,id:'test'+i})),
    ...[{id:'a/b'},{id:'a\n'},{label:'\tX'},{label:''},{label:'X\u202e'},{root_uri:data.rootUri},{schemes:['file']},
      ...[[],['rename'],['read','read'],['read','list'],['read','remove'],['read','upload'],['read','stream'],1].map(capabilities=>({capabilities}))]
      .map(bad=>[{...data,...bad}])])expect(()=>parse(value)).toThrow();
});
it('requires a fixed virtual root and rejects ambiguous or credential-bearing roots',()=>{
  for(const rootUri of ['file://disk/','file:///temp/','DEMO://host/','demo://host','demo:///host/','demo://user@host/',
    'demo://host:9/','demo://host/./','demo://host/../','demo://host//','demo://host/%2e%2e/','demo://host/a?x/',
    'demo://host/a#x/','demo://host/a\\b/','demo://host/\n','demo://host/'+'x'.repeat(510)+'/']){
    expect(()=>parse([{...data,rootUri}]),rootUri).toThrow();
  }
});

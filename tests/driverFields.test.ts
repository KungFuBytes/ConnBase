import {readFileSync} from 'node:fs';
import {expect,it} from 'vitest';
import {parsePublishManifest} from '../src/main/tools/localTools';
import type {DriverField} from '../src/shared/types/connection';
import {driverDefaults,driverForm,requireDriverValues} from '../src/shared/utils/driverFields';

const manifest=JSON.parse(readFileSync('plugins/connectors/mysql/manifest.json','utf8'));
const parse=(fields:unknown,actions?:unknown)=>{
  const spec=structuredClone(manifest);
  spec.extension.runtime.profile.fields=fields;
  if(actions!==undefined)spec.extension.runtime.profile.actions=actions;
  return parsePublishManifest(spec,Buffer.from('x'),undefined,'1'.repeat(64)).connector!.profile;
};
const fields:DriverField[]=[
  {key:'region',label:'区域',type:'select',required:true,options:[{label:'东',value:'east'},{label:'西',value:'west'}],default:'east'},
  {key:'proxy',label:'启用代理',type:'boolean',default:false},
  {key:'limit',label:'读取上限',type:'number',min:1,max:200,default:20},
  {key:'tenant',label:'租户',type:'text',requiredWhen:{anyOf:[{field:'region',oneOf:['west']},{field:'proxy',oneOf:[true]}]}},
  {key:'token',label:'授权令牌',type:'password',required:true,
    visibleWhen:{allOf:[{field:'proxy',oneOf:[true]},{not:{field:'region',oneOf:['west']}}]}},
];
it('checks the connector form in the actual package parser, including conditions and classification',()=>{
  expect(parse(fields).fields).toEqual(fields);
  const first=fields[0],secret=fields[4];
  for(const invalid of [null,[],[first,first],[{...secret,default:'bad'}],[{key:'apiKey',label:'API',type:'text'}],
    [first,{...secret,visibleWhen:{field:'region',oneOf:['other']}}],
    [...fields,{key:'db',label:'库',type:'text',requiredWhen:{field:'token',oneOf:['foo']}}],
    [fields[1],{...secret,visibleWhen:{field:'proxy',oneOf:['true']}}],
    [{...first,key:'constructor'}],[{...first,unknown:true}],[{...first,default:'bad'}],
    [{...first,options:[]}],[{...fields[2],min:21}],[{...fields[2],default:'12'}],[{...fields[1],default:'false'}],
    [{key:'mode',type:'text',label:'租户',visibleWhen:{field:'mode',oneOf:['self']}}]]) {
    expect(()=>parse(invalid)).toThrow();
  }
});
it('keeps file paths in the vault, never in ordinary fields, manifest defaults or conditions',()=>{
  const file={type:'file' as const,key:'privateKeyPath',label:'证书',required:true,accept:['.pem','.crt']};
  expect(parse([file]).fields).toEqual([file]);
  expect(parse([{type:'file',key:'identity',label:'密钥'}]).fields).toHaveLength(1);
  for(const accept of [[],['.pem','.pem'],['PEM'],['.PEM'],['.*'],['.foo/bar'],['.a.b'],null,
    ['.pem\n'],Array.from({length:13},(_,i)=>'.x'+i)])expect(()=>parse([{...file,accept}])).toThrow();
  for(const bad of [[{...file,default:'/etc/default.pem'}],[{...file,placeholder:'auto'}],
    [{...file,type:'password'}],[{...file,type:'text',key:'path'}],
    [file,{type:'boolean',key:'check',label:'检查',visibleWhen:{field:file.key,oneOf:['/test.pem']}}]]){
    expect(()=>parse(bad)).toThrow();
  }
  expect(driverForm([file],{}).problem).toContain('证书');
  const selected={driverSecrets:{privateKeyPath:'D:\\测试 文档\\local.PEM'}};
  expect(driverForm([file],selected).values).toEqual(selected);
  expect(driverForm([file],{savedSecrets:['driver.privateKeyPath']}).problem).toBe('');
  expect(()=>requireDriverValues([file],{driverOptions:{privateKeyPath:'/tmp/identity.pem'}})).toThrow();
  for(const path of ['../local.pem','https://server/input.pem','\\\\server\\doc.pem','C:partial.pem','/path/../key.pem',
    '/test.txt','D:\\test.pem:hidden.pem','/tmp/key.pem\n','//network/path.pem','C:\\con.pem']){
    expect(()=>requireDriverValues([file],{driverSecrets:{privateKeyPath:path}})).toThrow();
  }
  const hidden=[fields[1],{...file,visibleWhen:{field:'proxy',oneOf:[true]}}];
  expect(driverForm(hidden,{...selected,driverOptions:{proxy:false},savedSecrets:['driver.privateKeyPath']}).values)
    .toEqual({driverOptions:{proxy:false},savedSecrets:[]});
  expect(()=>requireDriverValues(hidden,selected)).toThrow();
});

it('validates declared form actions, placement, timeout and non-credential destinations',()=>{
  const action={id:'refresh',label:'刷新区域',when:'create',timeoutMs:2000,requiresValidForm:false,
    variant:'secondary',writes:['region','limit']};
  expect(parse(fields,[action]).actions).toEqual([action]);
  expect(parse(fields,[{id:'ping',label:'检测',writes:[],closeOnSuccess:true}]).actions).toHaveLength(1);
  const file={key:'cert',type:'file',label:'证书'};
  for(const invalid of [null,[],[action,action],[action,{...action,id:'other'}],
    ...[{id:'!'}, {id:'refresh '},{label:' '},{when:'preview'},{variant:'silent'},{timeoutMs:0},{timeoutMs:120001},
      {timeoutMs:1.1},{requiresValidForm:1},{closeOnSuccess:true},{undeclared:true},{writes:undefined},
      {writes:['cert']},{writes:['token']},{writes:['region','region']},{writes:['host']}].map(patch=>[{...action,...patch}])]){
    expect(()=>parse([...fields,file],invalid)).toThrow();
  }
});

it('does not reveal a dependent secret by negating a hidden or unfilled choice',()=>{
  const chain:DriverField[]=[
    {key:'enabled',type:'boolean',label:'配置代理'},
    {key:'mode',type:'text',label:'协议',default:'remote',visibleWhen:{field:'enabled',oneOf:[true]}},
    {key:'token',type:'password',label:'接入令牌',required:true,
      visibleWhen:{not:{anyOf:[{field:'mode',oneOf:['local']},{field:'enabled',oneOf:[false]}]}}},
    {key:'passphrase',type:'password',label:'验证口令',required:true,visibleWhen:{not:{field:'mode',oneOf:['local']}}},
  ];
  expect(parse(chain).fields).toEqual(chain);
  const form=driverForm(chain,{driverOptions:{enabled:false,mode:'remote'},savedSecrets:['driver.passphrase']});
  expect(form.visible.map(f=>f.key)).toEqual(['enabled']);
  expect(form.values.savedSecrets).toEqual([]);
  expect(driverForm(chain,{driverOptions:{enabled:true}}).problem).toBe('');
  expect(driverForm(chain,{driverOptions:{enabled:true,mode:'remote'}}).required.size).toBe(2);
});

it('uses typed defaults, evaluates prior visible fields only and omits hidden credentials',()=>{
  const defaults=driverDefaults(fields);
  expect(defaults).toEqual({region:'east',proxy:false,limit:20});
  const form=driverForm(fields,{driverOptions:defaults,driverSecrets:{token:'fixture'}});
  expect(form.problem).toBe('');
  expect(form.visible.map(f=>f.key)).not.toContain('token');
  expect(form.values.driverSecrets).toBeUndefined();
  const enabled={driverOptions:{...defaults,proxy:true}};
  const incomplete=driverForm(fields,enabled);
  expect(incomplete.errors.tenant).toBeTruthy();
  expect(incomplete.errors.token).toBeTruthy();
  expect(driverForm(fields,{...enabled,driverOptions:{...enabled.driverOptions,tenant:'demo'},savedSecrets:['driver.token']}).problem).toBe('');
  const hidden=driverForm(fields,{...enabled,driverOptions:{...enabled.driverOptions,tenant:'demo',region:'west'},savedSecrets:['password','driver.token']});
  expect(hidden.values.savedSecrets).toEqual(['password']);
  expect(driverForm(fields,{driverOptions:{...defaults,limit:201}}).errors.limit).toBeTruthy();
});

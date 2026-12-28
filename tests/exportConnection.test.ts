import {it,expect} from 'vitest';
import {exportConnection, exportConnections, parseConnectionExport} from '../src/main/storage/exportConnection';

it('导出只包含约定的连接字段，不能携带 URI 凭据、私钥、指纹或证书路径',()=>{
  const secret='private-canary';
  const conf={type:'mongodb',name:'example',host:'localhost',database:'test',port:27017,id:'demo',env:'dev',readOnly:true,
    password:secret,apiKey:secret,uri:'mongodb://a:'+secret+'@localhost',sshPrivateKey:secret,sshPrivateKeyPath:secret,
    sshPassphrase:secret,sftpHomePath:secret,createdAt:'',updatedAt:'',filePath:secret,extraField:secret,
    ssh:{enabled:true,host:'bastion',username:'demo',port:22,authMethod:'privateKey',privateKey:secret,
      privateKeyPath:secret,passphrase:secret,password:secret,hostFingerprint:secret},
    ssl:{enabled:true,rejectUnauthorized:true,caPath:secret,certPath:secret,keyPath:secret},
  } as const;
  expect(JSON.stringify(exportConnection(conf))).not.toContain(secret);
  expect(exportConnection(conf)).toMatchObject({host:'localhost',port:27017,readOnly:true,ssh:{enabled:true,host:'bastion'}});
  expect(exportConnection({...conf,host:conf.uri}).host).toBe('');
});

it('只导入当前 ConnBase 导出的完整连接文件，拒绝旧数组、未知版本和混合格式', () => {
  const conn = {
    type:'mysql', connectorId:'drivers.mysql', connectorSource:'local', id:'demo', env:'dev',
    name:'example', host:'localhost', port:3306, createdAt:'', updatedAt:'', password:'redacted',
    ssh:{ enabled:false, host:'', username:'', port:22, authMethod:'password' },
    ssl:{ enabled:false, rejectUnauthorized:true },
  } as const;
  const file = exportConnections([conn], []);
  const read = (data: unknown) => parseConnectionExport(JSON.stringify(data));
  expect(read(file).connections).toEqual([exportConnection(conn)]);
  expect(JSON.stringify(read(file))).not.toContain('redacted');
  for (const data of [
    file.connections, { connections:file.connections }, { ...file, version:undefined },
    { ...file, version:0 }, { ...file, version:2 }, { ...file, app:'NexusDB' },
    { ...file, groups:[{}] }, { ...file, connections:[...file.connections, { name:'old', type:'mysql' }] },
    { ...file, connections:[conn] },
    { ...file, connections:[{ ...exportConnection(conn), connectorSource:'remote' }] },
  ]) expect(() => read(data)).toThrow(/ConnBase/);
});

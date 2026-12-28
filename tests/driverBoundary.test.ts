import { mkdtempSync, readdirSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ConnectionRegistry } from '../src/main/drivers/registry';
import { setPluginReporter } from '../src/main/diagnostics/capture';
import { LocalToolStore } from '../src/main/tools/localTools';
import type { ConnectionConfig } from '../src/shared/types/connection';
import { describe, expect, it } from 'vitest';
import { buildToolPackage } from '../src/main/tools/buildPackage';

describe('独立连接器包', () => {
  it('空底座只执行已安装的驱动，断开后即使连接仍在，撤掉归档也无法再用旧实现连接',async()=>{
    const folder=mkdtempSync(join(tmpdir(),'cb-driver-'));
    const store=new LocalToolStore(folder);
    const registry=new ConnectionRegistry();
    registry.plugins.attach(store);
    const config:ConnectionConfig = {
      id:'db',type:'sqlite',name:'test',connectorId:'drivers.sqlite',connectorSource:'local',
      host:'',port:0,filePath:':memory:',env:'local',createdAt:'',updatedAt:'',
      ssh:{enabled:false,host:'',username:'',port:22,authMethod:'password'},
      ssl:{enabled:false,rejectUnauthorized:true}
    };
    const install=async()=>store.install((await store.preview('examples/optional/sqlite.cbp')).token);
    const failures:unknown[]=[];
    setPluginReporter((code,plugin)=>failures.push([code,plugin]));
    try {
      expect(await registry.connect(config)).toMatchObject({status:'error',diagnostic:{stage:'plugin'}});
      await install();
      expect((await registry.connect(config)).status).toBe('connected');
      const result=await registry.getSqlAdapter(config.id).executeQuery('SELECT 6*7 AS answer');
      expect(result.results[0].rows).toEqual([{answer:42}]);
      const invalid=await registry.getSqlAdapter(config.id).executeQuery('SELECT * FROM missing_table');
      expect(invalid.hasError).toBe(true);
      expect(failures).toHaveLength(0);
      const [plugin]=store.list();
      await registry.disconnect(config.id);
      unlinkSync(join(folder,readdirSync(folder).find(file=>file.endsWith('.cbp'))!));
      expect(await registry.connect(config)).toMatchObject({status:'error',diagnostic:{stage:'plugin'}});
      store.uninstall('drivers.sqlite');
      expect((await registry.testConnection(config)).success).toBe(false);
      expect(failures).toEqual([['driver_failed',{id:plugin.id,version:plugin.version}]]);
      await install();
      expect((await registry.testConnection(config)).success).toBe(true);
    } finally {
      setPluginReporter();
      await registry.disconnectAll();
      rmSync(folder,{recursive:true,force:true});
    }
  });

  it('只安装数据库插件时不能调用 SSH 隧道，也不会直连降级',async()=>{
    const folder=mkdtempSync(join(tmpdir(),'cb-no-jump-'));
    const store=new LocalToolStore(folder);
    const registry=new ConnectionRegistry();
    registry.plugins.attach(store);
    try {
      const [mysql]=store.install((await store.preview('examples/optional/mysql.cbp')).token);
      const result=await registry.testConnection({
        id:'db',type:'mysql',name:'test',connectorId:mysql.id,connectorSource:'local',
        host:'127.0.0.1',port:1,env:'local',createdAt:'',updatedAt:'',
        ssh:{enabled:true,host:'127.0.0.1',username:'test',port:1,authMethod:'password'},
        ssl:{enabled:false,rejectUnauthorized:true}
      });
      expect(result).toMatchObject({success:false,diagnostic:{stage:'plugin',code:'PLUGIN_UNAVAILABLE'}});
      expect(result.message).toContain('SSH');
    } finally { rmSync(folder,{recursive:true,force:true}); }
  });

  it('拒绝只有内置驱动名称和端口的旧清单', () => {
    const legacy = {schemaVersion:'1.3',minAppVersion:'2.0.0-beta.4',kind:'connector',id:'drivers.mysql',version:'1.0.0',
      name:'MySQL',description:'旧清单',author:'ConnBase',targets:[],permissions:[],
      extension:{runtime:{type:'connector',driver:'mysql',defaultPort:3306},ui:false,ai:false}};
    expect(() => buildToolPackage(Buffer.from(JSON.stringify(legacy)))).toThrow(/driver.cjs|签名/);
  });
});

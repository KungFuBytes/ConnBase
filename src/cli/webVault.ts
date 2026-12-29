import {lstatSync,mkdirSync,existsSync,readFileSync,realpathSync} from 'node:fs';
import {isAbsolute,join,relative,sep} from 'node:path';
import {CryptoStore,seal,unseal} from '../main/security/cryptoStore';
import {AppStore} from '../main/storage/appStore';
import {AgentStore} from '../main/agent/agentStore';
import {PanelStorage} from '../main/plugins/panelStorage';
import {ExtensionGrants} from '../main/plugins/extensionGrants';

export interface WebStorage {dir:string;keyFile:string}
const setup='Web 同步需要独立的数据目录和服务密钥文件，请检查 CONNBASE_WEB_SYNC_DIR 与 CONNBASE_WEB_SYNC_KEY_FILE。';

export function webStorage(env:NodeJS.ProcessEnv){
  const dir=env.CONNBASE_WEB_SYNC_DIR,keyFile=env.CONNBASE_WEB_SYNC_KEY_FILE;
  if(dir===undefined&&keyFile===undefined)return;
  if(!dir||!keyFile)throw Error(setup);
  return {dir,keyFile};
}

export function openVaults({dir,keyFile}:WebStorage){
  try{
    if(!isAbsolute(dir)||!isAbsolute(keyFile)||!lstatSync(dir).isDirectory())throw Error();
    const keyStat=lstatSync(keyFile);
    if(!keyStat.isFile()||keyStat.size<64||keyStat.size>66)throw Error();
    dir=realpathSync(dir);
    const path=relative(dir,realpathSync(keyFile));
    if(!isAbsolute(path)&&!path.startsWith('..'+sep))throw Error();
    const raw=readFileSync(keyFile,'utf8');
    if(!/^[0-9a-f]{64}(?:\r?\n)?$/.test(raw))throw Error();
    const key=Buffer.from(raw.trim(),'hex');
    return (identity:string)=>{
      const folder=join(dir,identity),context='ConnBase Web v1 '+identity;
      if(existsSync(folder)){
        if(!lstatSync(folder).isDirectory())throw Error();
        for(const file of ['nexusdb-store.json','nexusdb-agent.json']){
          if(!lstatSync(join(folder,file)).isFile())throw Error();
        }
      }else mkdirSync(folder,{mode:0o700});
      const vault=new CryptoStore({
        webServiceKey:true,
        isEncryptionAvailable:()=>true,
        getSelectedStorageBackend:()=>'web-service-key',
        encryptString:plain=>Buffer.from(seal(key,Buffer.from(plain),context),'base64'),
        decryptString:data=>unseal(key,data.toString('base64'),context).toString('utf8'),
      });
      vault.prepare(folder);
      const store=new AppStore(folder,vault);
      const agent=new AgentStore(folder,vault);
      const storage=new PanelStorage(folder,vault,new ExtensionGrants(folder));
      // No plugins from a backup or server connector packages run in a Web vault.
      store.attachSyncSources({agent,storage,list:()=>[]});
      return store;
    };
  }catch{throw Error(setup);}
}

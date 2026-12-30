import {isDeepStrictEqual} from 'node:util';
import type {ConnectionConfig} from '../../shared/types/connection';
import {CONNECTION_SECRETS} from '../../shared/types/connection';
import {allowedHop,MAX_ROUTE_LAYERS,type NetworkLogin,type NetworkLayer} from '../../shared/types/network';
import type {ProfileItem,SyncScope} from '../../shared/types/sync';
import type {CryptoStore} from '../security/cryptoStore';
import {openConnection,sealConnection,viewConnection,type StoredConnection} from '../storage/connectionVault';
import {openProfile,validLayer,validSecrets,type StoredProfile} from '../storage/networkProfiles';
import {ScopeError,selected} from './scope';

export interface PortableProfile extends NetworkLayer {id:string}
type Login=Partial<Record<typeof CONNECTION_SECRETS[number]|'jumpFingerprint',string>>;
type HopLogin=Pick<NetworkLogin,'token'|'password'|'privateKey'|'passphrase'>;
export interface NetworkData {
  profiles:PortableProfile[];
  routes:Record<string,string[]>;
  profileSecrets:Record<string,HopLogin>;
  connectionSecrets:Record<string,Login>;
}
export interface LocalAccess {
  connections:StoredConnection[];
  networkProfiles?:StoredProfile[];
}

const object=(v:unknown)=>!!v && typeof v==='object' && !Array.isArray(v) && Object.getPrototypeOf(v)===Object.prototype;
const pin=(v:unknown)=>typeof v==='string' && /^SHA256:[a-zA-Z0-9+/]{43}$/.test(v);
const present=(v:unknown)=>typeof v==='string' && v.length>0 && Buffer.byteLength(v)<=1024*1024;
const portable=({id,name,env,kind,host,port,username,auth,fingerprint}:PortableProfile):PortableProfile=>
  ({id,name,env,kind,host,port,username,auth,...(fingerprint?{fingerprint}:{})});

export function localNetwork(state:LocalAccess):NetworkData{
  const profiles=state.networkProfiles??[];
  const byId=new Map(profiles.map(p=>[p.id,p]));
  const routes:NetworkData['routes']=Object.create(null);
  for(const {config:{id,route,env}} of state.connections){
    if(Array.isArray(route)&&route.every(ref=>{
      const current=byId.get(ref.id);
      return current && current.revision===ref.revision && current.env===env;
    }))routes[id]=route.map(p=>p.id);
  }
  return {profiles:profiles.map(portable),routes,profileSecrets:{},connectionSecrets:{}};
}

// Files, driver-defined fields and borrowed SSH grants are deliberately device-bound.
// A changed target or an abbreviated chain must never inherit the original login.
function transferable(c:ConnectionConfig){
  return c.type!=='sqlite'&&!c.filePath&&!c.sshPrivateKeyPath&&!c.ssh.privateKeyPath&&
    !c.ssl.caPath&&!c.ssl.keyPath&&!c.ssl.certPath&&!c.ssh.sharedFrom&&!Object.keys(c.driverOptions??{}).length;
}
const permitted=(c:ConnectionConfig,key:string)=>
  key==='password'||key==='apiKey'||(key==='uri'&&!c.route&&!c.ssh.enabled)||
  ((key==='sshPrivateKey'||key==='sshPassphrase')&&c.sshAuthMethod==='privateKey')||
  (c.ssh.enabled&&(c.ssh.authMethod==='password'?key==='ssh.password':key==='ssh.privateKey'||key==='ssh.passphrase'));

export function loginLabel(c:ConnectionConfig,values:object){
  const keys=Object.keys(values);
  if(!keys.length||!transferable(c)||keys.some(k=>!permitted(c,k)&&k!=='jumpFingerprint')||
    (c.ssh.enabled&&!pin(c.ssh.hostFingerprint??(values as Login).jumpFingerprint)))return;
  return [keys.includes('uri')&&'URI',keys.includes('password')&&'密码',keys.includes('apiKey')&&'API Key',
    keys.includes('sshPrivateKey')&&'私钥',keys.includes('ssh.password')&&'跳板机密码',
    keys.includes('ssh.privateKey')&&'跳板机私钥'].filter(Boolean).join('、')||undefined;
}

function validLogin(c:ConnectionConfig,login:Login){
  if(!object(login)||!loginLabel(c,login))return false;
  if(c.ssh.enabled!==Object.hasOwn(login,'jumpFingerprint')||
    (c.ssh.enabled&&(!c.ssh.host||!pin(login.jumpFingerprint)))||
    (login.sshPassphrase&&!login.sshPrivateKey)||(login['ssh.passphrase']&&!login['ssh.privateKey']))return false;
  return Object.entries(login).every(([key,v])=>present(v)&&(key==='jumpFingerprint'||permitted(c,key)));
}

export function checkNetwork(data:NetworkData & {connections:ConnectionConfig[]}){
  const bad=()=>{throw Error('快照中的网络配置、路由或登录凭据无效。');};
  if(!Array.isArray(data.profiles)||data.profiles.length>128||!object(data.routes)||
    !object(data.profileSecrets)||!object(data.connectionSecrets))bad();
  const profiles=new Map<string,PortableProfile>(),names=new Set<string>();
  data.profiles.forEach((p,i)=>{
    if(!object(p)||p.id!=='n'+i||!validLayer(p)||!isDeepStrictEqual(p,portable(p)))bad();
    const key=p.env+':'+p.name.toLowerCase();
    if(names.has(key))bad();
    names.add(key);profiles.set(p.id,p);
  });
  for(const [id,values] of Object.entries(data.profileSecrets)){
    const p=profiles.get(id);
    if(!p||p.auth==='none'||!object(values)||
      Object.keys(values).some(k=>!['token','password','privateKey','passphrase'].includes(k))||
      !validSecrets({...p,...values}))bad();
  }
  const connections=new Map(data.connections.map(c=>[c.id,c]));
  for(const [id,path] of Object.entries(data.routes)){
    const c=connections.get(id);
    if(!c||c.route!=='unbound'||!Array.isArray(path)||!path.length||path.length>MAX_ROUTE_LAYERS||
      new Set(path).size!==path.length||path.some((n,i)=>profiles.get(n)?.env!==c.env||!allowedHop(profiles.get(n)!.kind,i)))bad();
  }
  for(const [id,login] of Object.entries(data.connectionSecrets)){
    const c=connections.get(id);
    if(!c||!validLogin(c,login)||(c.route&&(!data.routes[id]||data.routes[id].some(n=>
      profiles.get(n)!.auth!=='none'&&!data.profileSecrets[n]))))bad();
  }
}

export function readHop(crypto:CryptoStore,row:StoredProfile):HopLogin{
  const {token,password,privateKey,passphrase}=openProfile(crypto,row);
  return { ...(token?{token}:{}),...(password?{password}:{}),...(privateKey?{privateKey}:{}),...(passphrase!==undefined?{passphrase}:{}) };
}
export function readLogin(crypto:CryptoStore,row:StoredConnection):Login{
  if(!loginLabel(row.config,row.credentials))throw new ScopeError();
  const c=openConnection(crypto,viewConnection(row),row);
  const result:Login={};
  for(const key of CONNECTION_SECRETS){
    const value=key==='ssh.password'?c.ssh.password:key==='ssh.privateKey'?c.ssh.privateKey:
      key==='ssh.passphrase'?c.ssh.passphrase:c[key];
    if(value!==undefined)result[key]=value;
  }
  if(c.ssh.enabled)result.jumpFingerprint=c.ssh.hostFingerprint;
  return result;
}
export function importLogin(crypto:CryptoStore,c:ConnectionConfig,login:Login|undefined):StoredConnection{
  if(!login)return {config:c,credentials:{}};
  const {'ssh.password':password,'ssh.privateKey':privateKey,'ssh.passphrase':passphrase,jumpFingerprint,...base}=login;
  const ssh={...c.ssh,password,privateKey,passphrase};
  if(jumpFingerprint)ssh.hostFingerprint=jumpFingerprint;
  return sealConnection(crypto,{...c,...base,ssh});
}

export function projectNetwork(data:NetworkData,scope:SyncScope,connections:Map<string,string>,
  local?:{state:LocalAccess;crypto:CryptoStore}):NetworkData{
  const selectedProfiles=selected(data.profiles,scope.profiles,p=>p.id);
  const aliases=new Map(selectedProfiles.map((p,i)=>[p.id,'n'+i]));
  const profiles=selectedProfiles.map(p=>({...p,id:aliases.get(p.id)!}));
  const result:NetworkData={profiles,routes:{},profileSecrets:{},connectionSecrets:{}};
  for(const [id,alias] of connections){
    const route=Object.hasOwn(data.routes,id)?data.routes[id]:undefined;
    if(route?.every(n=>aliases.has(n)))result.routes[alias]=route.map(n=>aliases.get(n)!);
  }
  const saved=new Map(local?.state.networkProfiles?.map(p=>[p.id,p]));
  const records=new Map(local?.state.connections.map(row=>[row.config.id,row]));
  for(const id of scope.profileSecrets){
    const alias=aliases.get(id);
    if(!alias)throw new ScopeError();
    const hop=saved.get(id);
    if(local&&!hop?.credential)throw new ScopeError();
    const value=local?readHop(local.crypto,hop!):data.profileSecrets[id];
    if(!value)throw new ScopeError();
    result.profileSecrets[alias]=value;
  }
  for(const id of scope.connectionSecrets){
    const alias=connections.get(id);
    if(!alias)throw new ScopeError();
    const value=local?readLogin(local.crypto,records.get(id)!):data.connectionSecrets[id];
    if(!value)throw new ScopeError();
    result.connectionSecrets[alias]=value;
  }
  return result;
}

export function networkLoginLabel(auth:NetworkLayer['auth']){
  return auth==='token'?'隧道令牌':auth==='privateKey'?'私钥':'密码';
}

export function profileItems(data:NetworkData,local?:StoredProfile[]):ProfileItem[]{
  const saved=new Set(local?.filter(p=>p.credential).map(p=>p.id));
  return data.profiles.map(({id,name,env,kind,host,port,auth,fingerprint})=>({
    id,name,env,kind,host,port,auth,fingerprint,
    login:saved.has(id)||Object.hasOwn(data.profileSecrets,id)?networkLoginLabel(auth):undefined
  }));
}

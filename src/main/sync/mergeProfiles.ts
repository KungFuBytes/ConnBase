import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type {NetworkRef} from '../../shared/types/connection';
import type {SyncPlan} from '../../shared/types/sync';
import type {CryptoStore} from '../security/cryptoStore';
import {sealProfile,validProfiles,type StoredProfile} from '../storage/networkProfiles';
import {readHop,type NetworkData,type PortableProfile} from './network';

function copyName(original:string,n:number){
  const suffix=' (同步副本 '+n+')';
  let prefix=original.slice(0,56-suffix.length).trimEnd();
  if(/[\uD800-\uDBFF]$/.test(prefix))prefix=prefix.slice(0,-1);
  return prefix+suffix;
}
function same(a:PortableProfile,b:PortableProfile){
  return a.kind===b.kind&&a.auth===b.auth&&a.host===b.host&&a.port===b.port&&a.username===b.username&&
    a.env===b.env&&a.fingerprint===b.fingerprint;
}

// A conflict must not borrow local credentials or implicitly change the endpoint of another connection.
export function mergeProfiles(crypto:CryptoStore,local:StoredProfile[],data:NetworkData,plan:SyncPlan){
  const networkProfiles=local.slice();
  const aliases=new Map<string,NetworkRef>(),claimed=new Set<string>();
  for(const row of data.profiles){
    const {id,name:original,...fields}=row;
    const login=data.profileSecrets[id];
    for(let n=0;;n++){
      const name=n?copyName(original,n):original;
      const current=networkProfiles.find(p=>p.env===row.env&&p.name.toLowerCase()===name.toLowerCase());
      if(current){
        if(claimed.has(current.id)||!same(row,current)||!!login!==!!current.credential||
          (login&&!isDeepStrictEqual(readHop(crypto,current),login)))continue;
        aliases.set(id,{id:current.id,revision:current.revision});
        claimed.add(current.id);
        plan.skipped++;
      }else{
        if(networkProfiles.length>=128)throw Error('网络配置超过 128 项，请减少恢复范围。');
        const added=login?sealProfile(crypto,{...fields,name,...login},networkProfiles):
          {...fields,name,id:randomUUID(),revision:randomUUID()};
        aliases.set(id,{id:added.id,revision:added.revision});
        claimed.add(added.id);
        networkProfiles.push(added);
        if(n)plan.conflicts.push({kind:'profile',name:original,copy:name});
        plan.profiles++;
      }
      break;
    }
  }
  if(!validProfiles(networkProfiles))throw Error('恢复后的网络配置无效。');
  return {networkProfiles,aliases};
}

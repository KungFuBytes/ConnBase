import {expect,it,vi} from 'vitest';
import {forwardDraft,privateAddress} from '../src/shared/utils/sshForward';
import {allowPeer,lanAddresses,matchesNetwork,publishForward} from '../src/main/drivers/sshForward';

const lan={address:'192.168.44.7',peer:'192.168.44.21'};
const subnet={address:lan.address,netmask:'255.255.255.0'};
vi.mock('node:os',()=>({
  networkInterfaces:()=>({
    adapter:[{...subnet,family:'IPv4',internal:false},{address:'192.168.44.2',family:'IPv4',internal:true},
      {address:'192.168.44.3',family:'IPv6',internal:false},{address:'8.8.8.8',family:'IPv4',internal:false}],
  }),
}));

it('allows one private IPv4 peer on one selected subnet, never wildcard, broadcast, self or ambiguous adapters',()=>{
  expect(forwardDraft(undefined)).toBeUndefined();
  expect(forwardDraft(1)).toEqual({port:1});
  expect(forwardDraft(undefined,lan)).toEqual({lan});
  expect(lanAddresses()).toEqual([lan.address]);
  expect(allowPeer(lan,lan.peer,lan.address)).toBe(true);
  expect(allowPeer(lan,lan.peer,'127.0.0.1')).toBe(false);
  expect(allowPeer(lan,'192.168.44.22',lan.address)).toBe(false);
  for(const ip of ['0.0.0.0','127.0.0.1','169.254.77.1','192.168.1.1 ','172.32.0.1','10.0.0.01',
    '224.1.2.3','::ffff:10.1.2.3','10.1.2.256','0xA.1.2.3'])expect(privateAddress(ip)).toBe(false);
  for(const ip of ['172.16.0.1','172.31.240.1','10.1.2.3','192.168.3.37'])expect(privateAddress(ip)).toBe(true);
  for(const peer of [lan.address,'192.168.44.0','192.168.44.255','192.168.45.5'])
    expect(matchesNetwork({...lan,peer},[subnet])).toBe(false);
  for(const rows of [[],[subnet,subnet],[subnet,{...subnet,address:lan.peer}],[{...subnet,netmask:'255.255.0.1'}]])
    expect(matchesNetwork(lan,rows)).toBe(false);
});

it('does not listen before approval and rechecks cancellation while consent is pending',async()=>{
  const ctl=new AbortController(),tunnel={localHost:'127.0.0.1',localPort:42633,close:async()=>{}};
  const args=[ctl.signal,()=>true,vi.fn()] as const;
  await expect(publishForward({lan},tunnel,...args)).rejects.toMatchObject({code:'SSH_LAN_DECLINED'});
  const rejected=vi.fn(async()=>false);
  await expect(publishForward({lan,port:5678},tunnel,...args,rejected)).rejects.toMatchObject({code:'SSH_LAN_DECLINED'});
  expect(rejected).toHaveBeenCalledWith(lan,5678,ctl.signal);
  await expect(publishForward({lan},{...tunnel,localHost:lan.address},...args,rejected)).rejects.toMatchObject({code:'SSH_LISTENER'});
  const pending=publishForward({lan},tunnel,...args,async (_lan,port,signal)=>{
    expect(port).toBe(tunnel.localPort);
    ctl.abort();
    expect(signal.aborted).toBe(true);
    return true;
  });
  await expect(pending).rejects.toMatchObject({name:'AbortError'});
  expect(args[2]).not.toHaveBeenCalled();
});

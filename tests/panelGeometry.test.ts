import {expect,it} from 'vitest';
import {panelBounds} from '../src/main/plugins/panelGeometry';

const client={width:1000,height:700};
const rect={x:231.1,y:103.25,width:630.5,height:541.6};

it('places child contents inside the scaled workbench and clips during a window resize',()=>{
  expect(panelBounds(rect,client,1)).toEqual({x:232,y:104,width:629,height:540});
  expect(panelBounds(rect,client,1.25)).toEqual({x:289,y:130,width:711,height:570});
  expect(panelBounds(null,client,1)).toBeNull();
  expect(panelBounds({...rect,x:1000},client,1)).toBeNull();
  expect(panelBounds({...rect,y:700},client,1)).toBeNull();
  expect(panelBounds({...rect,width:0.2},client,1)).toBeNull();
});

it('rejects ambiguous, unbounded or off-screen panel placement requests',()=>{
  for(const spec of [undefined,{},false,[],{...rect,url:'x'},{...rect,width:'100'},{...rect,height:NaN},
    {...rect,x:-1},{...rect,width:Infinity},{...rect,height:-5},{...rect,y:0},{...rect,width:1e12}]){
    expect(()=>panelBounds(spec,client,1)).toThrow();
  }
});

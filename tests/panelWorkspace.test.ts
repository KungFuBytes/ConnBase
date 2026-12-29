import {expect,it} from 'vitest';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {workspaceService} from '../src/shared/utils/panelWorkspace';
import {floatingPosition,fitFloating,tuckFloating} from '../src/main/plugins/floatingGeometry';

it('separates navigation, file chooser and widget grants and rejects additional authority',()=>{
  expect(workspaceService({op:'openPanel',viewId:null})).toBe('workspace:tabs');
  expect(workspaceService({op:'openPanel',viewId:'review',context:'草稿'})).toBe('workspace:tabs');
  expect(workspaceService({op:'openWorkbench',viewId:'review'})).toBe('workspace:tabs');
  expect(workspaceService({op:'setTitle',title:null})).toBe('workspace:tabs');
  expect(workspaceService({op:'setTitle',title:'草稿 · 2'})).toBe('workspace:tabs');
  expect(workspaceService({op:'openFiles'})).toBe('workspace:files');
  const open={op:'openFloating',viewId:'review',width:480,height:260};
  expect(workspaceService(open)).toBe('workspace:floating');
  expect(workspaceService({op:'endDrag',snap:false})).toBe('workspace:floating');
  for(const bad of [null,[],{},'open', {...open,toolId:'other'}, {...open,viewId:null},
    {...open,x:90},{...open,width:NaN},{...open,height:1.5},{...open,context:'😀'.repeat(1100)},
    {op:'openFiles',providerId:'x'},{op:'openFiles',connectionId:'db'},{op:'openFiles',path:'/'},
    {op:'openPanel',viewId:'../id'},{op:'openPanel',viewId:null,context:'shadow default'},
    {op:'openPanel',viewId:'view',context:{key:'key'}},{op:'openPanel',viewId:'view',context:'\ud800'},
    {op:'setTitle',title:''},{op:'setTitle',title:'ab\ncd'},{op:'setTitle',title:'test\u202e'},
    {op:'setTitle',title:'x'.repeat(49)},{op:'setTitle',title:' title'},{op:'close',token:'fake'},
    {op:'endDrag',snap:0},{op:'closeFloating',viewId:'*'},{op:'openWorkbench',viewId:'1'},
    {op:'beginDrag',screenX:0},{op:'external'}])expect(workspaceService(bad)).toBeUndefined();
});

it('keeps the widget reachable on negative-origin displays and remembers the nearest crossed edge',()=>{
  const area={x:-1300,y:50,width:1200,height:840};
  const middle={x:-900,y:151,width:350,height:210};
  expect(fitFloating(middle,area,true)).toEqual({...middle,edge:null});
  const right=fitFloating({...middle,x:1100},area,true);
  expect(right).toEqual({...middle,x:-450,edge:'right'});
  expect(tuckFloating(right,area).x).toBe(-108);
  expect(fitFloating({...middle,x:-2055},area,true).edge).toBe('left');
  expect(fitFloating({...middle,y:6},area,true).edge).toBe('top');
  expect(fitFloating({...middle,y:1701},area,true).edge).toBe('bottom');
  expect(fitFloating({...middle,x:-2055},area,false)).toMatchObject({edge:null,x:-1300});
  expect(fitFloating({...middle,width:6000,height:9000},area,false)).toMatchObject({width:960,height:720});
  expect(fitFloating({...middle,width:1,height:1},area,false)).toMatchObject({width:240,height:120});
});

it('persists only geometry, isolates keys, rejects corrupt reads and refuses to overwrite them',()=>{
  const dir=mkdtempSync(join(tmpdir(),'cb-geometry-'));
  try{
    const pos=floatingPosition(dir,'b'.repeat(64),'mini');
    expect(pos.read()).toBeUndefined();
    const box={x:50,y:20,width:330,height:220,edge:'top' as const};
    pos.write(box);
    expect(floatingPosition(dir,'b'.repeat(64),'mini').read()).toEqual(box);
    expect(floatingPosition(dir,'b'.repeat(64),'other').read()).toBeUndefined();
    expect(floatingPosition(dir,'c'.repeat(64),'mini').read()).toBeUndefined();
    for(const bad of ['{',JSON.stringify({...box,edge:'bad'}),JSON.stringify({...box,context:'leak'})]){
      writeFileSync(pos.path,bad);
      expect(pos.read).toThrow();
      expect(()=>pos.write(box)).toThrow();
      expect(readFileSync(pos.path,'utf8')).toBe(bad);
    }
  }finally{rmSync(dir,{recursive:true,force:true});}
});

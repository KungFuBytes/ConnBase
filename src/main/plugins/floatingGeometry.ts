import {lstatSync,mkdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import type {Rectangle} from 'electron';
import {persistSettings} from './extensionGrants';

const sides=['left','right','top','bottom'] as const;
export type FloatingBox=Rectangle & {edge:typeof sides[number]|null};

export function fitFloating(rect:Rectangle,area:Rectangle,snap:boolean):FloatingBox{
  const width=Math.min(area.width,960,Math.max(240,rect.width));
  const height=Math.min(area.height,720,Math.max(120,rect.height));
  const right=area.x+area.width-width,bottom=area.y+area.height-height;
  const x=Math.max(area.x,Math.min(right,rect.x)),y=Math.max(area.y,Math.min(bottom,rect.y));
  const gaps=[rect.x-area.x,right-rect.x,rect.y-area.y,bottom-rect.y];
  const min=Math.min(...gaps);
  return {x,y,width,height,edge:snap && min<=0?sides[gaps.indexOf(min)]:null};
}

export function anchorFloating(rect:FloatingBox,area:Rectangle):FloatingBox{
  const box=fitFloating(rect,area,false);
  box.edge=rect.edge;
  if(box.edge==='left')box.x=area.x;
  if(box.edge==='right')box.x=area.x+area.width-box.width;
  if(box.edge==='top')box.y=area.y;
  if(box.edge==='bottom')box.y=area.y+area.height-box.height;
  return box;
}

export function tuckFloating(rect:FloatingBox,area:Rectangle):Rectangle{
  let {x,y,width,height,edge}=rect;
  if(edge==='left')x=area.x+8-width;
  if(edge==='right')x=area.x+area.width-8;
  if(edge==='top')y=area.y+8-height;
  if(edge==='bottom')y=area.y+area.height-8;
  return {x,y,width,height};
}

function valid(box:FloatingBox){
  return box && Object.keys(box).length===5 && (box.edge===null || sides.includes(box.edge)) &&
    [box.x,box.y,box.width,box.height].every(n=>Number.isInteger(n) && Math.abs(n)<1000000) &&
    box.width>0 && box.width<=960 && box.height>0 && box.height<=720;
}

// Store only host geometry, scoped to one installed package and declared workbench.
export function floatingPosition(directory:string,scope:string,id:string){
  if(!/^[0-9a-f]{64}$/.test(scope) || !/^[a-z][a-z0-9_-]{0,31}$/.test(id))throw Error('浮窗标识无效');
  const folder=join(directory,'panel-positions'),path=join(folder,scope+'-'+id+'.json');
  const read=():FloatingBox|undefined=>{
    try{
      mkdirSync(folder,{recursive:true,mode:0o700});
      if(!lstatSync(folder).isDirectory())throw Error();
      const info=lstatSync(path,{throwIfNoEntry:false});
      if(!info)return;
      if(!info.isFile() || info.size>512)throw Error();
      const box=JSON.parse(readFileSync(path,'utf8'));
      if(!valid(box))throw Error();
      return box;
    }catch{throw Error('无法读取浮窗位置，已保留原文件');}
  };
  return {path,read,write(box:FloatingBox){
    if(!valid(box))throw Error('浮窗位置无效');
    read();
    persistSettings(path,box);
  }};
}

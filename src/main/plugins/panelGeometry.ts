import {isRecord,requireValid} from '../tools/localToolPackage';
import type {PanelBounds} from '../../shared/types/pluginScript';

/** The renderer reports CSS pixels. Native child views use device independent pixels.
 * Round inward so that a guest never overlaps adjacent controls during layout changes. */
export function panelBounds(raw:unknown,client:{width:number;height:number},zoom:number):PanelBounds|null {
  if(raw===null)return null;
  const message='插件面板位置无效';
  requireValid(isRecord(raw) && Object.keys(raw).length===4,message);
  const {x,y,width,height}=raw;
  const size=(value:unknown):value is number=>typeof value==='number' && Number.isFinite(value) && value<=100_000;
  requireValid(size(x) && x>=0 && size(y) && y>=48 && size(width) && width>0 &&
    size(height) && height>0 && Number.isFinite(zoom) && zoom>0,message);
  const left=Math.ceil(x*zoom),top=Math.ceil(y*zoom);
  const right=Math.min(client.width,Math.floor((x+width)*zoom));
  const bottom=Math.min(client.height,Math.floor((y+height)*zoom));
  return right>left && bottom>top?{x:left,y:top,width:right-left,height:bottom-top}:null;
}

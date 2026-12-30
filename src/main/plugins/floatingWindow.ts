import {screen,type BrowserWindow,type Rectangle,type Point} from 'electron';
import {anchorFloating,fitFloating,floatingPosition,tuckFloating,type FloatingBox} from './floatingGeometry';

function overlaps(a:Rectangle,b:Rectangle){
  return a.x<b.x+b.width && b.x<a.x+a.width && a.y<b.y+b.height && b.y<a.y+a.height;
}
function inside(p:Point,r:Rectangle){
  return p.x>=r.x && p.x<r.x+r.width && p.y>=r.y && p.y<r.y+r.height;
}
function initialBox(width:number,height:number,saved?:FloatingBox){
  if(saved && screen.getAllDisplays().some(d=>overlaps(d.workArea,saved))){
    return anchorFloating(saved,screen.getDisplayMatching(saved).workArea);
  }
  const area=screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  return fitFloating({width,height,x:area.x+area.width-width-18,y:area.y+18},area,false);
}

export function floatingLayout(directory:string,scope:string,id:string,width:number,height:number){
  const storage=floatingPosition(directory,scope,id);
  const box=initialBox(width,height,storage.read());
  const {x,y}=box;
  return {storage,box,options:{x,y,width:box.width,height:box.height,frame:false,alwaysOnTop:true,
    resizable:false,fullscreenable:false,maximizable:false,minimizable:false,skipTaskbar:true}};
}

// Electron's screen coordinates are desktop-independent pixels. No cursor positions cross the bridge.
export class FloatingWindow {
  private box:FloatingBox;
  private dragging?:{dx:number;dy:number;last:Point;since:number;moved:number};
  private motion?:ReturnType<typeof setInterval>;
  private dock?:ReturnType<typeof setInterval>;
  private tucked=false;
  private away=0;
  constructor(private win:BrowserWindow,private layout:ReturnType<typeof floatingLayout>){
    this.box=layout.box;
    this.trackEdge();
    screen.on('display-removed',this.relocate);
    screen.on('display-metrics-changed',this.relocate);
    screen.on('display-added',this.relocate);
    win.on('blur',this.stop);
  }

  private relocate=()=>{
    this.clearMotion();
    this.box=initialBox(this.box.width,this.box.height,this.box);
    this.reveal();
    this.trackEdge();
  };

  private apply({x,y,width,height}:Rectangle){
    if(!this.win.isDestroyed())this.win.setBounds({x,y,width,height});
  }
  private reveal(){
    this.away=0;
    this.tucked=false;
    this.apply(this.box);
  }
  focus(){
    this.reveal();
    this.win.show();
    this.win.focus();
  }

  private trackEdge(){
    clearInterval(this.dock);
    if(!this.box.edge)return;
    const area=screen.getDisplayMatching(this.box).workArea;
    const tucked=tuckFloating(this.box,area);
    // Never hide onto another screen or behind a taskbar.
    const display=screen.getDisplayMatching(this.box);
    const {edge}=this.box;
    if(screen.getAllDisplays().some(d=>d.id!==display.id && overlaps(tucked,d.bounds)) ||
      (edge==='left' && area.x!==display.bounds.x) ||
      (edge==='right' && area.x+area.width!==display.bounds.x+display.bounds.width) ||
      (edge==='top' && area.y!==display.bounds.y) ||
      (edge==='bottom' && area.y+area.height!==display.bounds.y+display.bounds.height))return;
    this.dock=setInterval(()=>{
      if(this.win.isDestroyed() || !this.win.isVisible())return;
      const cursor=screen.getCursorScreenPoint();
      if(inside(cursor,this.tucked?tucked:this.box)){
        this.away=0;
        if(this.tucked)this.reveal();
      }else if(!this.tucked){
        this.away ||= Date.now();
        if(Date.now()-this.away>=2500){this.tucked=true;this.apply(tucked);}
      }
    },100);
  }

  begin(){
    if(this.dragging || this.tucked)return;
    const last=screen.getCursorScreenPoint();
    if(!inside(last,this.box))return;
    clearInterval(this.dock);
    this.dragging={dx:last.x-this.box.x,dy:last.y-this.box.y,last,since:Date.now(),moved:Date.now()};
    this.motion=setInterval(()=>{
      const d=this.dragging;
      if(!d)return;
      const cursor=screen.getCursorScreenPoint();
      if(Date.now()-d.moved>900 || Date.now()-d.since>30000)return this.stop();
      if(d.last.x===cursor.x && d.last.y===cursor.y)return;
      d.last=cursor;
      d.moved=Date.now();
      this.apply({...this.box,x:cursor.x-d.dx,y:cursor.y-d.dy});
    },16);
  }

  private clearMotion(){
    clearInterval(this.motion);
    this.dragging=undefined;
  }

  private remember(){
    this.reveal();
    this.trackEdge();
    try{this.layout.storage.write(this.box);}
    catch{this.win.webContents.send('panels:positionFailed');}
  }

  private stop=()=>this.end(true);
  end(snap:boolean){
    const d=this.dragging;
    if(!d)return;
    this.clearMotion();
    const cursor=screen.getCursorScreenPoint();
    const area=screen.getDisplayNearestPoint(cursor).workArea;
    this.box=fitFloating({...this.box,x:cursor.x-d.dx,y:cursor.y-d.dy},area,snap);
    this.remember();
  }
  resize(width:number,height:number){
    if(this.dragging)return;
    this.box=anchorFloating({...this.box,width,height},screen.getDisplayMatching(this.box).workArea);
    this.remember();
  }
  dispose(){
    this.clearMotion();
    clearInterval(this.dock);
    screen.off('display-removed',this.relocate);
    screen.off('display-metrics-changed',this.relocate);
    screen.off('display-added',this.relocate);
    this.win.off('blur',this.stop);
  }
}

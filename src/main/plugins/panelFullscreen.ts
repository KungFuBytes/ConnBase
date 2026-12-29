import type {BrowserWindow,Rectangle,Session,WebContents,WebContentsView} from 'electron';

// A panel has a dedicated session. No permission other than a focused fullscreen request is delegated.
export class PanelFullscreen {
  private entered=false;
  private restoreWindow=false;
  private bounds?:Rectangle;
  constructor(private host:BrowserWindow,private contents:WebContents,private view:WebContentsView|undefined,
    session:Session,private allowed:()=>boolean,private active:()=>boolean){
    const eligible=(sender:WebContents|null,permission:string)=>{
      try{return permission==='fullscreen' && sender===contents && active() && allowed() &&
        host.isFocused() && contents.isFocused();}
      catch{return false;}
    };
    session.setPermissionCheckHandler((sender,permission)=>eligible(sender,permission));
    session.setPermissionRequestHandler((sender,permission,reply)=>{
      const ok=eligible(sender,permission);
      if(ok && !this.entered)this.restoreWindow=!host.isFullScreen();
      reply(ok);
    });
    contents.on('enter-html-full-screen',()=>{
      this.entered=true;
      if(!eligible(contents,'fullscreen'))return this.exit();
      if(view){
        if(!host.isFullScreen()){this.restoreWindow=true;host.setFullScreen(true);}
        host.on('resize',this.resize);
        this.resize();
      }
    });
    contents.on('leave-html-full-screen',this.restore);
    contents.on('before-input-event',(event,input)=>{
      if(!this.entered || input.key!=='Escape' || input.type!=='keyDown')return;
      event.preventDefault();
      this.exit();
    });
  }
  get visible(){return this.entered;}
  place(rect:Rectangle){
    this.bounds=rect;
    if(!this.entered)this.view?.setBounds(rect);
  }
  private resize=()=>{
    if(this.host.isDestroyed() || this.contents.isDestroyed())return;
    const {width,height}=this.host.getContentBounds();
    this.view?.setBounds({x:0,y:0,width,height});
  };
  exit(){
    if(this.entered && !this.contents.isDestroyed())this.contents.send('panels:exitFullscreen');
  }
  private restore=()=>{
    if(!this.entered)return;
    this.entered=false;
    this.host.off('resize',this.resize);
    if(this.host.isDestroyed())return;
    if(this.restoreWindow && this.host.isFullScreen())this.host.setFullScreen(false);
    if(this.bounds && !this.contents.isDestroyed())this.view?.setBounds(this.bounds);
    this.restoreWindow=false;
  };
  dispose(){
    this.contents.off('leave-html-full-screen',this.restore);
    this.restore();
  }
}

param([int]$Owner,[string]$Title,[string]$Path,[string]$Contains)
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
using System.Collections.Generic;
public class TestDialog {
  public delegate bool Visit(IntPtr hwnd,IntPtr arg);
  [DllImport("user32.dll")] static extern bool EnumWindows(Visit cb,IntPtr arg);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent,Visit cb,IntPtr arg);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd,out int pid);
  [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd,StringBuilder name,int count);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd,StringBuilder name,int count);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr hwnd,int code,IntPtr wParam,string arg);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern bool PostMessage(IntPtr hwnd,int code,IntPtr wParam,IntPtr arg);
  static string Name(IntPtr hwnd,bool cls) {
    var b=new StringBuilder(1000);
    if(cls)GetClassName(hwnd,b,b.Capacity); else GetWindowText(hwnd,b,b.Capacity);
    return b.ToString();
  }
  public static bool Try(int pid,string title,string path,string contains) {
    IntPtr dialog=IntPtr.Zero, field=IntPtr.Zero;
    EnumWindows((h,v)=>{int p; GetWindowThreadProcessId(h,out p);
      if(p==pid && IsWindowVisible(h) && Name(h,true)=="#32770" && Name(h,false)==title){dialog=h;return false;}
      return true;},IntPtr.Zero);
    if(dialog==IntPtr.Zero)return false;
    bool ok=false;IntPtr yes=IntPtr.Zero;
    EnumChildWindows(dialog,(h,v)=>{
      if(Name(h,true)=="Edit" && (field==IntPtr.Zero || GetDlgCtrlID(h)==0x047C))field=h;
      if(Name(h,true)=="Button"){
        string label=Name(h,false).Replace("&","").Trim();
        int id=GetDlgCtrlID(h);
        if(id==1 || id==6 || label=="OK" || label=="Yes" || label.StartsWith("\u786e\u5b9a") || label.StartsWith("\u662f"))yes=h;
      }
      if(Name(h,true)=="Static" && !String.IsNullOrEmpty(contains) && Name(h,false).Contains(contains))ok=true;
      return true;},IntPtr.Zero);
    if(!String.IsNullOrEmpty(path)){
      if(field==IntPtr.Zero)return false;
      System.Threading.Thread.Sleep(1000);
      SendMessage(field,12,IntPtr.Zero,path);
      System.Threading.Thread.Sleep(300);
    } else {
      if(!ok || yes==IntPtr.Zero)return false;
      System.Threading.Thread.Sleep(240);
      SendMessage(yes,245,IntPtr.Zero,null);
      for(int w=0;w<10 && IsWindow(dialog) && IsWindowVisible(dialog);w++)System.Threading.Thread.Sleep(40);
      if(IsWindow(dialog) && IsWindowVisible(dialog))PostMessage(dialog,273,new IntPtr(GetDlgCtrlID(yes)),yes);
      return true;
    }
    System.Threading.Thread.Sleep(120);return PostMessage(dialog,273,new IntPtr(1),IntPtr.Zero);
  }
}
'@
for($i=0;$i -lt 100;$i++){
  if([TestDialog]::Try($Owner,$Title,$Path,$Contains)){exit 0}
  Start-Sleep -Milliseconds 100
}
throw "Expected test dialog not found: $Title"

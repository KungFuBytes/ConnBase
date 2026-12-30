using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace ConnBase {
  internal sealed partial class Host : ApplicationContext {
    static readonly Encoding Utf8 = new UTF8Encoding(false, true);
    static readonly string TestProfile = Environment.GetEnvironmentVariable("CONNBASE_TEST_PROFILE");
    static readonly string Home = Path.GetFullPath(String.IsNullOrEmpty(TestProfile)
      ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "ConnBaseCore")
      : TestProfile);
    static readonly string Bin = AppDomain.CurrentDomain.BaseDirectory;
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 67108864, RecursionLimit = 128 };
    readonly Dictionary<int, Surface> views = new Dictionary<int, Surface>();
    readonly Control dispatcher = new Control();
    readonly Process child = new Process();
    string ui;
    bool stopping;
    Task<CoreWebView2Environment> environment;

    static string Read(Map obj,string key,string fallback = "") {
      object result;
      return obj != null && obj.TryGetValue(key,out result) && result != null ? result.ToString() : fallback;
    }
    static int Number(Map obj,string key,int fallback = 0) {
      int result;
      return Int32.TryParse(Read(obj,key),out result) ? result : fallback;
    }
    static bool Flag(Map obj,string key) { return Read(obj,key) == "True"; }
    static void Error(string message) {
      MessageBox.Show(message,"ConnBase",MessageBoxButtons.OK,MessageBoxIcon.Error);
    }
    static string Digest(byte[] bytes) {
      using (var hash = SHA256.Create()) return BitConverter.ToString(hash.ComputeHash(bytes)).Replace("-","").ToLowerInvariant();
    }
    [STAThread]
    static int Main(string[] args) {
      try {
        if (args.Length != 0) return Utility(args[0]);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        bool first;
        using (var mutex = new Mutex(true, @"Local\ConnBase-" + Digest(Utf8.GetBytes(Home.ToUpperInvariant())),out first)) {
          if (!first) { MessageBox.Show("该工作空间已在另一个窗口中打开。","ConnBase"); return 1; }
          Directory.CreateDirectory(Home);
          CoreWebView2Environment.GetAvailableBrowserVersionString();
          using (var host = new Host()) Application.Run(host);
          mutex.ReleaseMutex();
        }
        return Environment.ExitCode;
      } catch (WebView2RuntimeNotFoundException e) {
        if (!String.IsNullOrEmpty(TestProfile)) Console.Error.WriteLine(e);
        else Error("未找到 Microsoft Edge WebView2 运行时。请先从 Microsoft 安装 WebView2 Evergreen，再启动 ConnBase。");
      } catch (Exception e) {
        if (!String.IsNullOrEmpty(TestProfile)) Console.Error.WriteLine(e);
        else if (args.Length == 0) Error("未能启动 ConnBase，现有数据已保留。\n" + e.Message);
      }
      return 1;
    }
    // Helper processes talk only over anonymous pipes. Sensitive values never enter argv.
    static int Utility(string command) {
      using (var input = new StreamReader(Console.OpenStandardInput(),Utf8,false))
      using (var output = new StreamWriter(Console.OpenStandardOutput(),Utf8)) {
        switch (command) {
          case "--seal": output.Write(Convert.ToBase64String(ProtectedData.Protect(Utf8.GetBytes(input.ReadToEnd()),null,DataProtectionScope.CurrentUser))); break;
          case "--open": output.Write(Utf8.GetString(ProtectedData.Unprotect(Convert.FromBase64String(input.ReadToEnd()),null,DataProtectionScope.CurrentUser))); break;
          case "--write-text": var value=input.ReadToEnd(); if(value.Length==0) Clipboard.Clear(); else Clipboard.SetText(value); break;
          case "--read-text": output.Write(Clipboard.GetText()); break;
          case "--cursor": var p=Cursor.Position; output.Write(Json.Serialize(new {x=p.X,y=p.Y})); break;
          case "--write-image":
            using (var bytes = new MemoryStream(Convert.FromBase64String(input.ReadToEnd())))
            using (var image = Image.FromStream(bytes)) Clipboard.SetImage(image);
            break;
          default: return 2;
        }
      }
      return 0;
    }

    Host() {
      dispatcher.CreateControl();
      var root = ActivateWorkbench();
      ui = Path.Combine(root,"ui");
      var start = new ProcessStartInfo(Path.Combine(Bin,"node.exe"),"main.cjs") {
        WorkingDirectory=root, UseShellExecute=false, CreateNoWindow=true,
        RedirectStandardInput=true, RedirectStandardOutput=true, RedirectStandardError=true,
        StandardOutputEncoding=Utf8, StandardErrorEncoding=Utf8
      };
      start.EnvironmentVariables.Clear();
      foreach (string key in new[]{"SystemRoot","WINDIR","USERPROFILE","APPDATA","LOCALAPPDATA","TEMP","TMP","COMSPEC","ProgramData","USERNAME","USERDOMAIN","HOMEDRIVE","HOMEPATH","SystemDrive","PATH","PATHEXT","ProgramFiles","ProgramFiles(x86)","NUMBER_OF_PROCESSORS"}) {
        var value=Environment.GetEnvironmentVariable(key);
        if (value!=null) start.EnvironmentVariables[key]=value;
      }
      start.EnvironmentVariables["CONNBASE_NATIVE_HOME"]=Home;
      start.EnvironmentVariables["CONNBASE_NATIVE_SHELL"]=Application.ExecutablePath;
      child.StartInfo=start;
      child.OutputDataReceived += (s,e) => {
        if(e.Data == null) Post(()=>Shutdown());
        else Post(()=>Dispatch(e.Data));
      };
      child.ErrorDataReceived += (s,e) => { /* Drain diagnostic output without logging private values. */ };
      SystemEvents.SessionSwitch += Switch;
      SystemEvents.PowerModeChanged += Power;
      CoreWebView2EnvironmentOptions options = null;
      int debugPort;
      if (!String.IsNullOrEmpty(TestProfile) &&
          Int32.TryParse(Environment.GetEnvironmentVariable("CONNBASE_TEST_DEBUG_PORT"), out debugPort) &&
          debugPort >= 1024 && debugPort <= 65535) {
        options = new CoreWebView2EnvironmentOptions { AdditionalBrowserArguments = "--remote-debugging-port=" + debugPort };
      }
      environment = CoreWebView2Environment.CreateAsync(null,Path.Combine(Home,"webview"),options);
      child.Start();
      child.BeginOutputReadLine();
      child.BeginErrorReadLine();
    }
    void Switch(object sender,SessionSwitchEventArgs e) {
      if(e.Reason==SessionSwitchReason.SessionLock) Post(()=>Send(new {type="system",value="lock-screen"}));
    }
    void Power(object sender,PowerModeChangedEventArgs e) {
      if (e.Mode==PowerModes.Suspend || e.Mode==PowerModes.Resume)
        Post(()=>Send(new {type="system",value=e.Mode==PowerModes.Suspend?"suspend":"resume"}));
    }
    void Post(Action action) {
      if(!dispatcher.IsDisposed) try { dispatcher.BeginInvoke(action); } catch (InvalidOperationException) {}
    }
    void Shutdown() {
      if(stopping) return;
      stopping=true;
      SystemEvents.SessionSwitch-=Switch;
      SystemEvents.PowerModeChanged-=Power;
      foreach(var pair in views) pair.Value.Dispose();
      if(!child.HasExited) {
        child.StandardInput.Close();
        if(!child.WaitForExit(3000)) child.Kill();
      } else if(child.ExitCode!=0) {
        Environment.ExitCode = 1;
        if (!String.IsNullOrEmpty(TestProfile)) Console.Error.WriteLine("Node host exited with " + child.ExitCode);
        else Error("本地服务意外退出，工作空间数据已保留。");
      }
      child.Dispose();
      ClearSession();
      dispatcher.Dispose();
      ExitThread();
    }
    void Send(object value) { Write(Json.Serialize(value)); }
    void Write(string line) {
      if(stopping) return;
      try {
        var bytes=Utf8.GetBytes(line+"\n");
        var pipe=child.StandardInput.BaseStream;
        pipe.Write(bytes,0,bytes.Length);
        pipe.Flush();
      } catch (IOException) { Shutdown(); }
    }
    async void Dispatch(string line) {
      if(stopping) return;
      string token="";
      int id=0;
      try {
        if(line.Length==0 || line[0]!='{') return;
        var msg=Json.Deserialize<Map>(line);
        token=Read(msg,"token");
        id=Number(msg,"owner");
        var cmd=Read(msg,"command");
        object data;
        msg.TryGetValue("value",out data);
        var options=data as Map;
        Surface view;
        views.TryGetValue(id,out view);
        object answer=null;
        switch(cmd) {
          case "quit": Shutdown(); return;
          case "error": Error(Read(options,"title")+"\n"+Read(options,"message")); return;
          case "create": await CreateSurface(id,options); break;
          case "destroy":
            if(view!=null) { views.Remove(id); view.Dispose(); }
            return;
          case "open": case "save": case "confirm": case "external": case "folder": case "openFile": case "manage":
            answer=Dialog(cmd,view==null?null:view.Form,data); break;
          case "event":
            if(view!=null && view.Web.CoreWebView2!=null) view.Web.CoreWebView2.PostWebMessageAsJson(Json.Serialize(data));
            return;
          default:
            if(view!=null) view.Action(cmd,data);
            return;
        }
        if(token!="") Send(new {type="answer",token,value=answer});
      } catch (Exception e) {
        if(token!="") Send(new {type="answer",token,failed=true});
        if(id==1 && !stopping && !views.ContainsKey(1)) {
          Environment.ExitCode = 1;
          if (!String.IsNullOrEmpty(TestProfile)) Console.Error.WriteLine(e);
          else Error("窗口初始化失败。\n"+e.Message);
          Shutdown();
        }
      }
    }

    sealed class Surface : IDisposable {
      public readonly Form Form;
      public readonly WebView2 Web = new WebView2 { AllowExternalDrop=false };
      public readonly bool Embedded;
      public float Scale { get { using(var ctx=Form.CreateGraphics()) return ctx.DpiX/96f; } }
      public Surface(Form form,bool embedded) { Form=form; Embedded=embedded; }
      public void Dispose() {
        Web.Dispose();
        if(!Embedded) Form.Dispose();
      }
      public void Action(string command,object value) {
        if(Web.IsDisposed) return;
        switch(command) {
          case "focus": Form.Activate(); Web.Focus(); break;
          case "visible":
            if(Embedded) { Web.Visible=(bool)value; if(Web.Visible)Web.BringToFront(); }
            else Form.Visible=(bool)value;
            break;
          case "reload": Web.Reload(); break;
          case "bounds":
            var b=(Map)value;
            // panelBounds has already converted the renderer's CSS pixels.
            const int z=1;
            var rect = new Rectangle((int)(Number(b,"x")*z),(int)(Number(b,"y")*z),
              (int)(Number(b,"width")*z),(int)(Number(b,"height")*z));
            if(Embedded) Web.Bounds=rect;
            else Form.Bounds=rect;
            break;
          case "top": Form.TopMost=(bool)value; break;
          case "title": Form.Text=(string)value; break;
          case "fullscreen":
            Form.FormBorderStyle=(bool)value?FormBorderStyle.None:FormBorderStyle.Sizable;
            Form.WindowState=(bool)value?FormWindowState.Maximized:FormWindowState.Normal;
            break;
          case "minimize": Form.WindowState=FormWindowState.Minimized; break;
          case "maximize": Form.WindowState=FormWindowState.Maximized; break;
          case "restore": Form.WindowState=FormWindowState.Normal; break;
        }
      }
    }
    static object Rect(Rectangle r) { return new {x=r.X,y=r.Y,width=r.Width,height=r.Height}; }
    void State(int id, Surface surface) {
      var f=surface.Form;
      if(stopping || f.IsDisposed || surface.Web.IsDisposed) return;
      Send(new {type="state",owner=id,value=new {
        client=Rect(f.ClientRectangle), bounds=Rect(surface.Embedded?surface.Web.Bounds:f.Bounds), area=Rect(Screen.FromControl(f).WorkingArea),
        zoom=surface.Scale, focused=f.ContainsFocus||Form.ActiveForm==f,
        maximized=f.WindowState==FormWindowState.Maximized,minimized=f.WindowState==FormWindowState.Minimized
      }});
    }
    async Task CreateSurface(int id,Map spec) {
      var embedded=Flag(spec,"embedded");
      var kind=Read(spec,"kind");
      if(id<1 || (id==1)!=(kind=="app") || (embedded && kind!="panel")) throw new InvalidDataException();
      var form=embedded?views[1].Form:new Form();
      var surface=new Surface(form,embedded);
      views.Add(id,surface);
      var web=surface.Web;
      try {
        if(embedded) web.Visible=false;
        else {
          var args=(Map)spec["options"];
          form.Icon=Icon.ExtractAssociatedIcon(Application.ExecutablePath);
          form.Text=Read(args,"title","ConnBase");
          form.TopMost=Flag(args,"alwaysOnTop");
          form.StartPosition=FormStartPosition.CenterScreen;
          form.MinimumSize=id==1?new Size(720,480):new Size(240,160);
          var size=Screen.PrimaryScreen.WorkingArea;
          form.Size=new Size(Math.Min(size.Width,Number(args,"width",1280)),Math.Min(size.Height,Number(args,"height",800)));
          if(args.ContainsKey("x") && args.ContainsKey("y")) {
            form.StartPosition=FormStartPosition.Manual;
            form.Location=new Point(Number(args,"x"),Number(args,"y"));
          }
          form.FormClosing+=(s,e)=>{
            if(!stopping && e.CloseReason==CloseReason.UserClosing) {
              e.Cancel=true;
              Send(new {type="close",owner=id});
            }
          };
          form.Resize+=(s,e)=>State(id,surface);
          form.Move+=(s,e)=>State(id,surface);
          form.Activated+=(s,e)=>State(id,surface);
          form.Deactivate+=(s,e)=>State(id,surface);
          web.Dock=DockStyle.Fill;
        }
        form.Controls.Add(web);
        if(id==1) form.Show();
        await web.EnsureCoreWebView2Async(await environment);
        var core=web.CoreWebView2;
        core.Settings.AreHostObjectsAllowed=false;
        core.Settings.AreDefaultScriptDialogsEnabled=kind=="app";
        core.Settings.AreDefaultContextMenusEnabled=false;
        core.Settings.AreDevToolsEnabled=false;
        core.Settings.IsZoomControlEnabled=false;
        core.Settings.AreBrowserAcceleratorKeysEnabled=false;
        core.Settings.IsGeneralAutofillEnabled=false;
        core.Settings.IsPasswordAutosaveEnabled=false;
        core.Settings.IsPinchZoomEnabled=false;
        var host=kind+".connbase.invalid";
        var origin="https://"+host+"/";
        var page=origin+(id==1?"index":kind)+".html";
        core.SetVirtualHostNameToFolderMapping(host,ui,CoreWebView2HostResourceAccessKind.Deny);
        core.NewWindowRequested+=(s,e)=>e.Handled=true;
        core.DownloadStarting+=(s,e)=>e.Cancel=true;
        core.PermissionRequested+=(s,e)=>e.State=CoreWebView2PermissionState.Deny;
        core.NavigationStarting+=(s,e)=>e.Cancel=e.Uri!=page;
        core.FrameNavigationStarting+=(s,e)=>e.Cancel=kind!="panel" || (e.Uri!="about:srcdoc" && e.Uri!="about:blank");
        core.AddWebResourceRequestedFilter("*",CoreWebView2WebResourceContext.All);
        var assets=new Dictionary<string,Map>(StringComparer.Ordinal);
        if(kind=="panel") foreach(Map item in Values(spec,"assets")) assets.Add(Read(item,"url"),item);
        core.WebResourceRequested+=(s,e)=>{
          string url=e.Request.Uri;
          Map asset;
          if(e.Request.Method=="GET" && assets.TryGetValue(url,out asset)) {
            var bytes=new MemoryStream(Convert.FromBase64String(Read(asset,"bytes")),false);
            e.Response=core.Environment.CreateWebResourceResponse(bytes,200,"OK",
              "Content-Type: "+Read(asset,"mime")+"\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n"+
              "Access-Control-Allow-Origin: *\r\nCross-Origin-Resource-Policy: cross-origin\r\nContent-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox");
            return;
          }
          if(!url.StartsWith(origin,StringComparison.Ordinal) && !url.StartsWith("data:") &&
             !url.StartsWith("blob:") && !url.StartsWith("about:"))
            e.Response=core.Environment.CreateWebResourceResponse(null,403,"Blocked","");
        };
        // Only top-level messages from this specific wrapper are forwarded. Never trust an id from JS.
        core.WebMessageReceived+=(s,e)=>{
          if(e.Source!=page || core.Source!=page || web.IsDisposed) return;
          var raw=e.WebMessageAsJson;
          if(raw.Length<=33554432) Write("{\"type\":\"ipc\",\"owner\":"+id+",\"value\":"+raw.Replace("\n"," ").Replace("\r"," ")+"}");
        };
        var loaded=new TaskCompletionSource<bool>();
        core.NavigationCompleted+=(s,e)=>{
          if(e.IsSuccess) loaded.TrySetResult(true);
          else loaded.TrySetException(new IOException(e.WebErrorStatus.ToString()));
        };
        core.ProcessFailed+=(s,e)=>{
          if(e.ProcessFailedKind==CoreWebView2ProcessFailedKind.RenderProcessExited ||
             e.ProcessFailedKind==CoreWebView2ProcessFailedKind.BrowserProcessExited) {
            Environment.ExitCode = 1;
            if (!String.IsNullOrEmpty(TestProfile)) Console.Error.WriteLine("WebView2 ProcessFailed: " + e.ProcessFailedKind);
            else Error("WebView2 已退出，请重新启动 ConnBase。");
            if(id==1) Shutdown();
          }
        };
        State(id,surface);
        core.Navigate(page);
        await loaded.Task;
      } catch { surface.Dispose(); views.Remove(id); throw; }
    }
  }
}

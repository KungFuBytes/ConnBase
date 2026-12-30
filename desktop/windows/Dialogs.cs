using System;
using System.Drawing;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Collections;
using System.Windows.Forms;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace ConnBase {
  internal sealed partial class Host {
    static object[] Values(Map data,string key) {
      object obj;
      return data.TryGetValue(key,out obj) && obj is IEnumerable ? ((IEnumerable)obj).Cast<object>().ToArray() : new object[0];
    }
    static int Confirm(Form parent,Map options) {
      var buttons=Values(options,"buttons");
      if(buttons.Length==0) buttons=new object[]{"确定"};
      int cancel=Number(options,"cancelId",buttons.Length-1), result=cancel;
      using(var form=new Form {Text=Read(options,"title","ConnBase"),StartPosition=FormStartPosition.CenterParent,
        ClientSize=new Size(560,260),MinimizeBox=false,MaximizeBox=false,ShowInTaskbar=false,MinimumSize=new Size(420,220)}) {
        var row=new FlowLayoutPanel {Dock=DockStyle.Bottom,FlowDirection=FlowDirection.RightToLeft,Height=52,Padding=new Padding(6)};
        var text=new TextBox {Multiline=true,ReadOnly=true,ScrollBars=ScrollBars.Vertical,BorderStyle=BorderStyle.None,
          TabStop=false,Text=String.Join("\n\n",Read(options,"message"),Read(options,"detail")).Replace("\r\n","\n").Replace("\n","\r\n"),Dock=DockStyle.Fill};
        var box=new Panel {Padding=new Padding(16),Dock=DockStyle.Fill};
        box.Controls.Add(text);
        form.Controls.Add(box);
        form.Controls.Add(row);
        for(int i=buttons.Length-1;i>=0;i--) {
          int index=i;
          var btn=new Button {Text=buttons[i].ToString(),AutoSize=true,MinimumSize=new Size(84,30),UseMnemonic=false};
          btn.Click+=(s,e)=>{result=index;form.Close();};
          if(index==cancel) { form.CancelButton=btn;form.ActiveControl=btn; }
          row.Controls.Add(btn);
        }
        form.ShowDialog(parent);
        return result;
      }
    }
    object Dialog(string cmd,Form form,object value) {
      var data=value as Map;
      if(cmd=="manage") return Manage(form);
      if(cmd=="confirm") return new {response=Confirm(form,data),checkboxChecked=false};
      if(cmd=="open" || cmd=="save") {
        var props=Values(data,"properties");
        var initial=Read(data,"defaultPath");
        if(props.Contains("openDirectory")) {
          using(var folder=new FolderBrowserDialog {Description=Read(data,"title"),SelectedPath=initial}) {
            bool ok=folder.ShowDialog(form)==DialogResult.OK;
            return new {canceled=!ok,filePaths=ok?new[]{folder.SelectedPath}:new string[0]};
          }
        }
        using(FileDialog d=cmd=="open"?(FileDialog)new OpenFileDialog{Multiselect=props.Contains("multiSelections")}:new SaveFileDialog()) {
          d.Title=Read(data,"title");
          if(Directory.Exists(initial)) d.InitialDirectory=initial;
          else if(initial!="") { d.FileName=Path.GetFileName(initial);d.InitialDirectory=Path.GetDirectoryName(initial); }
          var filters=Values(data,"filters").OfType<Map>();
          d.Filter=String.Join("|",filters.Select(x=>Read(x,"name","文件").Replace("|","")+"|"+
            String.Join(";",Values(x,"extensions").Select(ext=>"*."+ext))));
          bool ok=d.ShowDialog(form)==DialogResult.OK;
          return new { canceled=!ok,filePaths=ok?d.FileNames:new string[0],filePath=ok?d.FileName:null };
        }
      }
      string arg=(string)value;
      if(cmd=="external") {
        Uri link;
        if(!Uri.TryCreate(arg,UriKind.Absolute,out link) || link.Scheme!="https" || String.IsNullOrEmpty(link.Host)) throw new InvalidDataException();
        Process.Start(new ProcessStartInfo(link.AbsoluteUri){UseShellExecute=true});
      } else if(cmd=="folder" || cmd=="openFile") {
        if(!Path.IsPathRooted(arg) || arg.StartsWith(@"\\") || arg.Contains("\"")) throw new InvalidDataException();
        var full=Path.GetFullPath(arg);
        if(cmd=="folder") Process.Start(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows),"explorer.exe"),"/select,\""+full+"\"");
        else if(Directory.Exists(full) || new[]{".txt",".log",".csv",".json",".sql",".md",".xlsx"}.Contains(Path.GetExtension(full).ToLowerInvariant()))
          Process.Start(new ProcessStartInfo(full){UseShellExecute=true});
        else return "此文件类型不能自动打开，请在文件夹中查看。";
      }
      return "";
    }
  }
}

using System;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Windows.Forms;

namespace ConnBase {
  internal sealed partial class Host {
    static readonly string Installed = Path.Combine(Home,"workbench.cbw");
    string session;
    bool changed;

    // CBW code runs with host privileges. Only the exact archive pinned at build time may execute.
    static byte[] Verify(string path) {
      using(var file=new FileStream(path,FileMode.Open,FileAccess.Read,FileShare.Read)) {
        if(file.Length<=0 || file.Length>67108864) throw new InvalidDataException("工作台包大小无效。");
        byte[] bytes=new BinaryReader(file).ReadBytes((int)file.Length);
        if(Digest(bytes)!=Build.Workbench) throw new InvalidDataException("工作台与当前底座不匹配或文件已损坏，请选择同一发行版提供的 .cbw 文件。");
        return bytes;
      }
    }
    string ActivateWorkbench() {
      if(!Directory.EnumerateFileSystemEntries(Home,"workbench.cbw").Any()) return Bin;
      byte[] bytes;
      try { bytes=Verify(Installed); }
      catch(InvalidDataException e) {
        if(MessageBox.Show(e.Message+"\n将原包移到备份并仅启动底座？", "ConnBase",MessageBoxButtons.YesNo,
            MessageBoxIcon.Warning,MessageBoxDefaultButton.Button2)!=DialogResult.Yes) throw;
        File.Move(Installed,Installed+"."+Guid.NewGuid().ToString("N")+".bak");
        return Bin;
      }
      session=Path.Combine(Home,"sessions",Guid.NewGuid().ToString("N"));
      Directory.CreateDirectory(session);
      try {
        using(var zip=new ZipArchive(new MemoryStream(bytes),ZipArchiveMode.Read)) {
          long remaining=134217728;
          foreach(var entry in zip.Entries) {
            string key=entry.FullName.Replace('\\','/');
            if(key.EndsWith("/")) continue;
            var path=Path.GetFullPath(Path.Combine(session,key));
            if(key.Contains(":") || !path.StartsWith(session+Path.DirectorySeparatorChar,StringComparison.Ordinal)
               || (remaining-=entry.Length)<0) throw new InvalidDataException();
            Directory.CreateDirectory(Path.GetDirectoryName(path));
            using(var input=entry.Open())
            using(var output=new FileStream(path,FileMode.CreateNew,FileAccess.Write)) input.CopyTo(output);
          }
        }
        return session;
      } catch { ClearSession(); throw; }
    }
    void ClearSession() {
      if(session==null) return;
      try { Directory.Delete(session,true); }
      catch(IOException) {} catch(UnauthorizedAccessException) {}
    }
    bool Manage(Form form) {
      if(changed) { MessageBox.Show(form,"请关闭并重新打开 ConnBase，使工作台变更生效。"); return false; }
      try {
        if(session==null) {
          if(Build.Workbench.Length==0) throw new InvalidOperationException("此构建没有指定受信任的工作台。");
          using(var dialog=new OpenFileDialog {Title="安装与当前底座匹配的工作台",Filter="ConnBase 工作台 (*.cbw)|*.cbw"}) {
            if(dialog.ShowDialog(form)!=DialogResult.OK) return false;
            var bytes=Verify(dialog.FileName);
            if(MessageBox.Show(form,"安装数据工作台 "+Build.WorkbenchVersion+"？\n此扩展拥有桌面端权限，已核对发行包的完整性。","ConnBase",
              MessageBoxButtons.OKCancel,MessageBoxIcon.Question,MessageBoxDefaultButton.Button2)!=DialogResult.OK) return false;
            var temp=Installed+"."+Guid.NewGuid().ToString("N")+".tmp";
            try { File.WriteAllBytes(temp,bytes); File.Move(temp,Installed); }
            finally { if(File.Exists(temp)) File.Delete(temp); }
          }
        } else {
          if(MessageBox.Show(form,"卸载数据工作台？保留连接、插件和工作空间数据。","ConnBase",
              MessageBoxButtons.OKCancel,MessageBoxIcon.Question,MessageBoxDefaultButton.Button2)!=DialogResult.OK) return false;
          Verify(Installed);
          File.Delete(Installed);
        }
        changed=true;
        MessageBox.Show(form,"变更已保存。请先保存工作，再重新启动 ConnBase。","ConnBase");
        return true;
      } catch(Exception e) { Error(e.Message); return false; }
    }
  }
}

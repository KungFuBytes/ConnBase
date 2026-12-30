# Windows 轻量底座

Windows 轻量版提供两个独立文件。安装程序只放连接管理、凭据保护、插件运行和授权、扩展中心、文件服务、通用 AI、MCP/CLI 和更新等宿主能力。主程序不会预装连接器、工具或数据工作台。

| 文件 | 用途 |
| --- | --- |
| `ConnBase-Setup-<版本>-x64.exe` | Windows x64 单用户安装程序。包含本地 Node 服务，使用系统 WebView2。严格小于 50,000,000 字节。 |
| `ConnBase-Data-<工作台版本>-for-<版本>-win-x64.cbw` | 可选的受信任数据工作台。提供 SQL、对象树、数据表、NoSQL、SSH/SFTP、导入导出、比对、日志等界面和执行逻辑。 |
| `*.cbp` | 按需安装的连接器或工具。开发机上的样例在 `examples/optional`。 |

体积限制只计算 Windows 安装程序，不包含可选扩展、解压后的程序目录、系统运行时和工作空间。普通插件继续使用 SDK 1.3 的 CBP 契约。数据工作台使用独立的 1.1 工作台契约，包含与主程序同权限的代码和匹配的界面，只接收本次构建固定摘要的包。

## 安装

1. 使用 Windows x64、.NET Framework 4.8 和 [Microsoft Edge WebView2 Evergreen](https://developer.microsoft.com/microsoft-edge/webview2/)。机器缺少 WebView2 时先安装运行时。客户端不会在首次运行时下载浏览器或 Electron。
2. 在可信来源取得 EXE 和相应的 `.sha256`。用 PowerShell 的 `Get-FileHash -Algorithm SHA256` 核对文件。本版未做 Windows 发布者签名，更新清单使用单独的签名。
3. 运行 EXE，启动菜单和桌面入口为 **ConnBase Core**。默认安装在 `%LOCALAPPDATA%\Programs\ConnBaseCore`。程序使用独立的 `%APPDATA%\ConnBaseCore` 工作空间和 Windows 当前用户的凭据保护。原桌面版、已有连接和用户文件保留在原处。
4. 在 **扩展中心 → 官方目录** 选择 GitHub 或 Gitee，预览版本和权限并确认安装。也可选择 **导入本地插件** 安装 `.cbp`。只有已在对应渠道发行的版本可以在线取得。
5. 需要数据界面时，打开 **扩展中心 → 安装数据工作台**，选择与这个安装包配套的 `.cbw`，核对后重启。卸载工作台也在扩展中心完成，保存工作并重启。插件安装状态和连接继续保留。

## 试用

- **格式化 JSON**。只安装 `json.cbp`，从扩展中心的已安装列表打开独立窗口，在输入框粘贴 `{"value":42}`，点击「格式化」。不需要数据库或数据工作台。
- **SQLite**。安装数据工作台和 `sqlite.cbp`。选择「新建连接」，指定 SQLite 文件，测试并连接，按 `Ctrl+T` 打开查询，执行 `SELECT 41 + 1 AS result`。结果应为 `42`。
- **Binlog**。安装数据工作台、MySQL 连接器和 Binlog 工具，绑定匹配的 MySQL 连接，新建连接时先测试。使用者需要具备目标日志的读取权限。

升级时先退出客户端。新构建会在启动时重新核对已装工作台。包不匹配时可以取消启动，或明确同意将原包移到备份，再进入底座安装配套版本。读取失败时保留原文件。卸载应用不会移除工作空间。应用升级与插件升级分开，数据库密码和用户目录不得打包。

## 开发与验收

使用本仓库锁定的 `plugins` 提交。Windows x64 构建机需要 pnpm、Node、.NET Framework 的 x64 C# 编译器、PowerShell、curl、tar 和 NSIS 3。脚本支持 `MAKENSIS` 指定编译器绝对路径，也可使用 PATH 上的 makensis 或本机 electron-builder 的 NSIS 缓存。构建依赖的版本和 SHA-256 位于 `scripts/build-core-win.mjs`，首次构建需获取 [WebView2 SDK](https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.4443.33) 和 [Node Windows x64](https://nodejs.org/dist/v22.24.0/SHASUMS256.txt)。

```powershell
git submodule update --init --recursive
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm dist:win
pnpm verify:win
```

产物位于 `release/core-win`。只分发根目录的 EXE、对应的可选 CBW 和校验文件，不分发测试目录、配置、供应商缓存和解压后的程序。只构建不接受工作台的独立底座可用 `node scripts/build-core-win.mjs --core-only`。完整验收要求工作台和本地 SQLite、JSON 样例包已准备好。

验收在临时目录静默安装，使用独立配置，跳过桌面、开始菜单和卸载注册项写入。测试会打开真实窗口和文件对话框，通过进程号及提示文字限定操作范围，验证凭据保护、插件、损坏包、工作台、覆盖安装、锁定、查询和卸载。只有验收进程使用临时的本地调试端口。

运行时的页面只连接本机管道桥接。主页面和插件面板分离，面板按自身窗口身份调用获准的接口。文件访问需通过原生选择框授权。针对第三方插件，仍需单独验证本机设备、拖放、剪贴板、网络和外部进程权限。

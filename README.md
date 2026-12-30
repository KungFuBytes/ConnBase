# ConnBase

**Windows 上的开源连接管理器，按需安装数据工作台和工具。** 保存一次 MySQL 连接，就能用它查表、执行 SQL，或在 Binlog 里追踪一笔订单从写入到删除的全过程。

[Windows 安装指南](docs/ConnBase-使用指南.md) · [官方插件](https://github.com/KungFuBytes/ConnBase-Plugins) · [插件开发](sdk/README.md) · [更新说明](docs/版本与更新.md) · [MIT](LICENSE)

![MySQL Binlog 分析实测，按表统计插入、更新和删除事件](docs/screenshots/mysql-binlog.png)

## 下载 Windows x64 测试版

| 文件 | 什么时候装 | GitHub | Gitee |
| --- | --- | --- | --- |
| **ConnBase 2.0.0-beta.5** · EXE | 先装底座，管理连接、凭据、插件和权限 | [GitHub 安装包](https://github.com/KungFuBytes/ConnBase/releases/download/v2.0.0-beta.5/ConnBase-Setup-2.0.0-beta.5-x64.exe) · [SHA-256](https://github.com/KungFuBytes/ConnBase/releases/download/v2.0.0-beta.5/ConnBase-Setup-2.0.0-beta.5-x64.exe.sha256) | [Gitee 安装包](https://gitee.com/chaolemen/connbase/releases/download/v2.0.0-beta.5/ConnBase-Setup-2.0.0-beta.5-x64.exe) · [SHA-256](https://gitee.com/chaolemen/connbase/releases/download/v2.0.0-beta.5/ConnBase-Setup-2.0.0-beta.5-x64.exe.sha256) |
| **数据工作台 1.1.1** · CBW | 需要 SQL、数据表、SSH / SFTP 或 Binlog 时再装 | [GitHub 工作台](https://github.com/KungFuBytes/ConnBase/releases/download/v2.0.0-beta.5/ConnBase-Data-1.1.1-for-2.0.0-beta.5-win-x64.cbw) · [SHA-256](https://github.com/KungFuBytes/ConnBase/releases/download/v2.0.0-beta.5/ConnBase-Data-1.1.1-for-2.0.0-beta.5-win-x64.cbw.sha256) | [Gitee 工作台](https://gitee.com/chaolemen/connbase/releases/download/v2.0.0-beta.5/ConnBase-Data-1.1.1-for-2.0.0-beta.5-win-x64.cbw) · [SHA-256](https://gitee.com/chaolemen/connbase/releases/download/v2.0.0-beta.5/ConnBase-Data-1.1.1-for-2.0.0-beta.5-win-x64.cbw.sha256) |

需要 .NET Framework 4.8 和系统 [WebView2 运行时](https://developer.microsoft.com/microsoft-edge/webview2/)。安装包小于 50 MB，不含连接器和工具。**工作台只与上表这一版底座配套**，请保留原始文件名。EXE 暂无 Windows 发布者签名，运行前请[核对 SHA-256](docs/ConnBase-使用指南.md#安装与启动)。

已有旧版的用户请先保存工作并备份。轻量版使用独立工作空间，旧版配置不会自动迁入。[升级与备份](docs/ConnBase-使用指南.md#覆盖安装)

## 从安装到第一次查询

1. 运行安装包，打开桌面上的 **ConnBase Core**。
2. 在 **扩展中心 → 安装数据工作台** 选择下载的 `.cbw`，确认后重启。
3. 在 **扩展中心 → 官方目录** 选 GitHub 或 Gitee，安装 SQLite 连接器。也可以[下载插件](https://gitee.com/chaolemen/connbase-plugins)，用 **导入本地插件** 打开 `.cbp`。
4. 新建 SQLite 连接，选择本机数据库文件。测试并连接后按 `Ctrl+T`，执行 `SELECT 41 + 1 AS result;`，结果应为 `42`。

![扩展中心管理单独安装的 SQLite、MySQL 连接器和 JSON 工具](docs/screenshots/extensions.png)

只想格式化 JSON？安装底座后，在扩展中心安装并打开 **JSON 格式化** 即可。这个工具不需要工作台和数据库连接。

## 追踪 MySQL 数据变更

在装好工作台的客户端中安装 **MySQL 连接器** 和 **Binlog 分析**。打开工具箱，绑定已有的 MySQL 连接，或新建连接并先测试。工具会检查连接器能力、日志是否开启和账号是否有权读取事件。

检测通过后，选一个日志文件，点击 **读取事件**。按库表和事件类型浏览，或做跨页统计，再跳回原始位置核对。页首截图来自本机 MySQL 8.4 的演示数据。[完整操作和权限排查](docs/ConnBase-使用指南.md#读取-mysql-binlog)

## 我们在做什么

让每个工具都能复用用户已经配好的连接，同时让用户看得清它会访问什么。底座负责连接管理、授权、插件运行和更新。工作台提供数据操作界面。连接器和工具独立发版，可单独启用、更新或卸载。

接下来会继续完善连接检测、故障提示和插件开发文档，让新工具接入时可以直接复用这些能力。官方插件免费开源，在 [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins) 和 [Gitee](https://gitee.com/chaolemen/connbase-plugins) 独立维护。

## 从源码启动

准备 Git、Node.js 24 和 pnpm 12.29.0。克隆时包含插件子模块，或按[镜像克隆步骤](CONTRIBUTING.md#准备开发环境)从 Gitee 获取。

```sh
git clone --recurse-submodules https://github.com/KungFuBytes/ConnBase.git
cd ConnBase
pnpm install --frozen-lockfile
pnpm setup:plugins
pnpm dev
```

`pnpm setup:plugins` 校验[官方插件版本和摘要](bundled-plugins.lock.json)。在 Windows 上执行 `pnpm dist:win` 构建安装包和工作台，执行 `pnpm verify:win` 做实机验收。[构建环境与验收范围](docs/Windows轻量底座.md)

- **开发插件** · [清单规范](sdk/MANIFEST.md) · [JSON Schema](sdk/manifest.schema.json) · [插件 API 1.3](docs/PLUGIN_API_1_3.md) · [独立插件开发](docs/独立插件开发.md)
- **参与项目** · [贡献指南](CONTRIBUTING.md) · [设计规范](docs/ConnBase-Design-System.md) · [安全说明](SECURITY.md)

反馈问题时请移除账号、令牌、连接配置、真实业务数据和未经脱敏的日志。

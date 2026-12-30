# ConnBase

### Connect Everything · 连接一切，让工具自由生长

**一个面向 AI 时代的开源、跨平台、可扩展的开发与运维工具平台。**

在 ConnBase 的同一个窗口里，你可以管理数据库和 SSH 连接、编写 SQL、查看表关系、分析 MySQL 日志。

**当前 dev 版** 使用系统 WebView2，安装包与数据工作台分开构建。请先看 [Windows 轻量底座安装与使用](docs/Windows轻量底座.md)。

**已发行的桌面版 · Windows x64 v2.0.0-beta.4**　[GitHub 下载](https://github.com/KungFuBytes/ConnBase/releases/download/v2.0.0-beta.4/ConnBase-Setup-2.0.0-beta.4-x64.exe) · [Gitee 下载](https://gitee.com/chaolemen/connbase/releases/download/v2.0.0-beta.4/ConnBase-Setup-2.0.0-beta.4-x64.exe) · [安装与校验](docs/ConnBase-使用指南.md)

已发行的 v2.0.0-beta.4 直接运行安装包，首次使用无需 Node.js、插件构建环境或数据库服务器。新配置已配好 12 个连接器和 4 个工具，可以直接打开 JSON 格式化面板或连接 SQLite。本测试版未做 Windows 代码签名，安装前请核对发行页上的 SHA-256。

**免费开源插件**　[GitHub 源码与下载](https://github.com/KungFuBytes/ConnBase-Plugins) · [Gitee 源码与下载](https://gitee.com/chaolemen/connbase-plugins) · [安装或更新插件](#当前开源版本)

**从 beta.3 升级**　请先退出客户端，备份配置，再手动运行上方安装包。若提示插件索引不受支持，可选择「备份并安装随附插件」。第三方插件需重新安装符合 1.3 规范的版本。详见[覆盖安装步骤](docs/ConnBase-使用指南.md#覆盖安装)。此后点击左上角 **ConnBase** 即可[检查客户端更新](docs/版本与更新.md)。

[界面预览](#界面预览) · [从源码安装](#从源码安装) · [第一次使用](#第一次使用) · [打包安装](#打包安装) · [开发路线图](#开发路线图) · [开发插件](sdk/README.md) · [参与共建](#参与共建)

[![ConnBase 深色主题下的 SQL 编辑器、SQLite 表结构与查询结果](docs/screenshots/sql-query.png)](docs/screenshots/sql-query.png)

**SQL 查询**　从 19,721 条模拟骑行记录中，找出 9 月出发次数最多的 10 个站点。左侧可查看字段和索引，右侧同时显示 SQL 和执行结果。

## 界面预览

以下截图来自 Windows 版 ConnBase v2.0.0-beta.2，使用演示数据和模拟日志。点击图片可查看大图。

| **连接工作台** · 按环境和分组管理连接 | **ER 关系图** · 查看表结构与外键关系 |
| :---: | :---: |
| [![连接工作台中的分组、标签和 12 个连接器](docs/screenshots/connections.png)](docs/screenshots/connections.png) | [![城市骑行示例库中 6 张表的外键关系](docs/screenshots/er-diagram.png)](docs/screenshots/er-diagram.png) |
| **MySQL Binlog** · 定位变更并核对事件详情 | **扩展中心** · 管理本地工具和调用权限 |
| [![按日志位置查看 MySQL 插入、更新和删除事件](docs/screenshots/mysql-binlog.png)](docs/screenshots/mysql-binlog.png) | [![在扩展中心管理 JSON、URL、Binlog 和 Base64 工具](docs/screenshots/extensions.png)](docs/screenshots/extensions.png) |

## 我们想做什么？

在日常开发和运维工作中，我们经常需要同时打开数据库客户端、SSH 终端、Redis 管理工具、接口调试工具以及各种格式转换工具。

每个工具都有独立的配置、操作方式和使用习惯。

我们希望通过 ConnBase，将这些能力汇集到一个统一的桌面工作台中。

**一次安装，按需扩展。缺少什么工具，就安装什么插件。**

更重要的是，每个人都可以借助 AI 和开放的 SDK，快速创造属于自己的工具，并分享给其他人使用。

## 我们正在构建的能力

| 方向 | 目标 |
|---|---|
| 🗄️ 数据库管理 | 支持主流数据库、国产数据库、SQL 编辑与数据分析 |
| 🖥️ 服务器运维 | SSH、SFTP、文件管理、日志分析与资源监控 |
| 🔌 插件生态 | 通过统一的插件规范，扩展各种连接器和专业工具 |
| 🤖 AI 智能助手 | SQL 编写、故障排查、日志分析、辅助生成插件 |
| 🛠️ 开发工具 | JSON、编码转换、接口调试、数据对比等常用工具 |
| 🌐 网络与物联网 | 逐步探索 MQTT、Modbus、串口及网络协议调试 |
| 🔒 本地与安全 | 本地优先、凭据保护、权限控制、支持离线环境 |
| 🧩 开放能力 | SDK、CLI、MCP，让其他程序和 AI 使用 ConnBase 的能力 |

## 我们希望 AI 能做什么？

我们希望将来你可以直接向 ConnBase 提出这样的需求。

- 帮我分析这条 SQL 为什么执行得这么慢。
- 帮我查一下昨天有哪些数据被误删了。
- 帮我分析服务器日志中的异常原因。
- 帮我对比两个数据库的表结构差异。
- 帮我写一个解析公司自定义报文的插件。

我们希望 AI 能够在用户授权和安全限制下，调用真实工具完成工作，并让每一步操作都可以检查和追溯。

## 开发路线图

### 第一阶段 · 基础工作台

- [x] 跨平台桌面客户端
- [x] 13 种连接器源码，随附其中 12 种。达梦仅提供适配器源码
- [x] SQL 编辑与数据管理
- [x] SSH / SFTP
- [x] MySQL Binlog 分析
- [x] 插件系统与开发 SDK
- [x] AI、CLI 与 MCP 基础能力
- [x] 本地插件安装

### 第二阶段 · 完善使用体验

- [x] 提供开箱即用的 Windows x64 安装包
- [ ] 提供 macOS 和 Linux 安装包
- [ ] 完善国产数据库兼容性
- [ ] 优化大数据量查询与展示性能
- [ ] 完善数据对比与结构对比
- [ ] 增强服务器监控与日志分析
- [ ] 完善 AI 辅助排障能力

### 第三阶段 · 丰富插件生态

- [ ] Docker、Kubernetes 管理插件
- [ ] Kafka、RabbitMQ 等中间件插件
- [ ] HTTP、WebSocket 接口调试插件
- [ ] MQTT、Modbus、串口调试插件
- [ ] AI 辅助生成、测试和打包插件
- [ ] 社区插件贡献与共享机制

以上规划将根据社区需求持续调整。

## 我们的理念

- **简单**，让复杂的专业工具更容易使用。
- **开放**，让开发者能够自由扩展功能。
- **安全**，让用户掌握自己的数据和操作权限。
- **自由**，按需安装，支持本地与离线使用。
- **共建**，让每一个人的经验都有机会成为其他人可以使用的工具。

## 参与共建

ConnBase 欢迎每一位开发者、运维工程师、数据库管理员和技术爱好者参与。

你可以[贡献代码](CONTRIBUTING.md)、[开发插件](docs/独立插件开发.md)、提交需求、反馈问题，也可以分享自己在实际工作中遇到的困难。

**我们希望最终做到，当你需要一个专业工具时，打开 ConnBase 就够了。**

## 当前开源版本

ConnBase 是基于 Electron、React 和 TypeScript 的桌面数据库工作台。你可以在同一窗口查询关系型数据库与 NoSQL 数据库、使用 SSH / SFTP、核对 MySQL Binlog 事件，或用 SDK 编写本地工具。

本仓库按 [MIT 许可证](LICENSE) 公开桌面端和 SDK。官方连接器和工具均免费开源，在独立的 **ConnBase-Plugins** 仓库维护，可在 [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins) 或 [Gitee](https://gitee.com/chaolemen/connbase-plugins) 查看源码、版本记录和插件下载链接。

只想补装或更新插件时，从插件仓库选择所需版本，下载 `.cbp` 并核对发行页的 SHA-256。在「扩展中心 → 导入本地插件」检查权限和依赖后确认安装。无需重新安装客户端。开源桌面版使用本地插件包。

第三方签名工具可在「扩展中心 → 发行目录」手动导入或[订阅审核与撤销记录](docs/ConnBase-使用指南.md#自动更新发行目录)。

## 从源码安装

准备 Git、[Node.js 24](https://nodejs.org/) 和 pnpm 12.29.0。需要安装 pnpm 时执行 `npm install -g pnpm@12.29.0`。插件源码由 Git 子模块固定到具体提交，下载仓库 ZIP 会缺少子模块。请在终端执行以下命令。

```sh
git clone --recurse-submodules https://github.com/KungFuBytes/ConnBase.git
cd ConnBase
pnpm install --frozen-lockfile
pnpm setup:plugins
pnpm dev
```

- 已有 Git 工作区时，先在根目录执行 `git submodule update --init --recursive`。也可参照[从 Gitee 克隆](CONTRIBUTING.md#准备开发环境)同时获取桌面和插件源码。
- `pnpm setup:plugins` 按 [bundled-plugins.lock.json](bundled-plugins.lock.json) 从插件发行页下载 12 个连接器和 4 个工具，校验后放入 [examples/optional](examples/optional)。无需生成签名密钥。
- `pnpm dev` 打开桌面工作台。开发时保留该终端，按 `Ctrl+C` 结束服务。若想脱离开发环境运行，可按下文生成安装包。

## 第一次使用

开发分支的操作说明见[迁入连接与结构对比](docs/迁入连接与结构对比.md)、[SQL 工作台与手动事务](docs/SQL工作台.md)、[表格编辑与数据对比](docs/表格编辑与数据对比.md)、[文件导入导出和 Excel 核对](docs/数据导入导出.md)。已发布的安装包可能尚未包含这些改动。

开发版还支持[跨库传输](docs/跨库传输.md)、[按条件批改](docs/按条件批改.md)和[本地 Binlog 行预览](docs/Binlog-行级解析验证.md)。需要在桌面关闭时访问指定表，可配置[独立只读 CLI、MCP 和 Web](docs/独立只读工作台.md)。

访问内网时，可在连接的[代理与多跳](docs/代理与多跳.md)中组合 SOCKS5、HTTP CONNECT 和 SSH，逐跳验证并在同一环境内复用。已有独立部署的隧道服务时，可用 [HTTP 隧道](docs/代理与多跳.md#http-隧道)作为第一跳。SSH 多跳需安装支持共享会话的 SSH/SFTP 2.0.2。桌面端可为最后一跳 SSH [指定本地端口或允许一台局域网设备使用](docs/共享跳板机.md#本地端口和局域网转发)，局域网访问每次连接都需要确认。

换机时，在右上角打开[同步工作台](docs/同步工作台.md)，通过加密文件、[GitHub、Gitee 或 GitLab 代码片段](docs/同步工作台.md#用代码片段同步)、HTTPS WebDAV 或 [S3 对象存储](docs/同步工作台.md#使用-s3-兼容对象存储)迁移连接、分组、固定对象、界面设置和可选的收藏 SQL。保存和恢复时可[逐项选择连接、收藏 SQL 和设置](docs/同步工作台.md#按条目选择)，并在预览中核对冲突。[网络配置和登录凭据](docs/同步工作台.md#迁移网络配置和登录凭据)、[同步服务凭据](docs/同步工作台.md#迁移同步服务凭据)和[AI 模型、插件面板设置](docs/同步工作台.md#迁移模型和插件面板设置)默认不保存。要迁移凭据或面板设置，保存和恢复时都需逐项选择并确认。插件授权留在本机。WebDAV 和 S3 支持[定时上传](docs/同步工作台.md#定时上传到-webdav-或-s3)，默认关闭。工作台有变化时才上传，远端版本冲突时暂停。

在桌面底部点击「MCP / CLI」，可[给不同客户端分配连接和工具权限](docs/MCP客户端.md)，单独重置或撤销各自的令牌。

需要脱离桌面运行时，使用[独立只读工作台与 Docker Compose](docs/独立只读工作台.md#容器运行)。按表和列授权，在本机通过 Web、MCP 或 CLI 读取，支持健康检查、重启、撤权和镜像回滚。 管理员可单独启用[WebDAV 同步](docs/独立只读工作台.md#web-工作台同步)，在浏览器和桌面端之间迁移加密工作台。

在本地开发版中，可从[官方目录](docs/官方插件目录.md)核对插件来源与权限。数据库连接可配置[共享跳板机](docs/共享跳板机.md)和[指定库生产保护](docs/生产库写入保护.md)。查询变慢时，先看[会话诊断](docs/会话诊断.md)，再按需选择[多连接只读分析](docs/AI-多连接只读分析.md)或将[脱敏快照](docs/插件数据快照.md)交给已安装工具。共享跳板机需要 SSH/SFTP 2.0.2，部分能力需要尚未发行的开发包。

**当前 Windows 开发版**通过「扩展中心」安装工作台与连接器。

**已发行桌面版和其他平台的集成版**首次启动时会为新配置自动安装随包插件。已有配置保留原有插件选择。需要补装时，在扩展中心选择随附的 `.cbp` 文件。Windows 和 Linux 的目录是程序旁的 `resources/bundled-plugins`，macOS 的目录是 `ConnBase.app/Contents/Resources/bundled-plugins`。

**源码开发模式**需要手动安装插件。打开「扩展中心 → 导入本地插件」，选择 `examples/optional/` 中的 `.cbp` 文件，核对名称和权限后确认安装。导入插件无需联网。

**不连接数据库也可以试用。** 在「扩展中心」找到「JSON 格式化」（源码开发模式先导入 `json.cbp`），点击「在工作台打开面板」，输入 `{"a":1}` 并格式化。

### 连接 MySQL 并查询

1. 按 `Ctrl+N` 新建 MySQL 连接。源码开发模式请先导入 `examples/optional/mysql.cbp`。
2. 填写测试实例的主机、端口和只读账号凭据。点击「测试连接」，成功后选择「保存并连接」。
3. 在连接下打开 SQL 查询，输入 `SELECT 1 AS result` 并按 `Ctrl+Enter` 执行。结果应有一行，`result` 的值为 `1`。

需要 SSH 跳板机时，确认 SSH 连接器已启用，启用 SSH 隧道并核对主机指纹。分析 MySQL Binlog 时，确认 Binlog 工具已启用，在工具箱选择匹配的 MySQL 连接或新建连接。连接后会自动检测二进制日志与读取权限。若驱动缺少日志检测接口，请先[更新 MySQL 连接器](docs/版本与更新.md#插件和连接器)。

**连接器驱动在桌面主进程中运行，可以读取当前连接凭据。** 只安装由可信密钥签名的驱动。工作台使用系统安全存储，应用锁默认关闭。共用设备请先阅读[本地安全说明](docs/本地安全.md)。启用模型服务前，检查允许发送的内容与工具权限。

## 打包安装

在含有插件子模块的工作区安装依赖后，按下表在目标平台打包。命令会执行 `pnpm prepare:desktop`，按发行锁校验 12 个连接器和 4 个工具，生成插件清单和第三方许可说明，最后将桌面产物写入 `release/`。构建桌面安装包无需签名私钥。

| 平台 | 打包命令 | 如何安装或启动 |
| --- | --- | --- |
| Windows x64 | `pnpm dist:win` | 运行 `release/core-win` 中的 Core 安装程序。可另装同批构建的 `.cbw`。 |
| macOS | `pnpm dist:mac` | 打开 DMG，将 ConnBase 拖到「应用程序」再启动。 |
| Linux | `pnpm dist:linux` | 选择对应架构的 DEB、RPM 或 AppImage，参见 [Linux 安装与升级](docs/Linux安装与升级.md)。 |

在 Debian 12 x64 上只构建 DEB 时，先安装 `binutils`（提供 `ar`）和 `xz-utils`，在项目根目录执行 `pnpm prepare:desktop` 和 `pnpm exec electron-builder --linux deb --x64 --publish never`。例如，安装 `2.0.0-beta.4` 时执行 `sudo apt install ./release/ConnBase-deb-2.0.0-beta.4-amd64.deb`，其他版本请替换为实际文件名。升级前退出程序，再用同一命令安装新包。以普通用户运行 `connbase`，并确保当前图形会话的系统密钥环已解锁。系统安全存储不可用时会报错，见[本地安全说明](docs/本地安全.md)。

安装后可运行 `pnpm verify:desktop /usr/bin/connbase` 验收 DEB 和 RPM，AppImage 传入可执行的 `.AppImage` 路径，macOS 使用 `/Applications/ConnBase.app/Contents/MacOS/ConnBase`。验收仅操作临时配置。新配置会校验随包插件摘要与驱动签名，校验失败时请重新获取完整安装包。请勿将签名私钥复制到安装包或用户设备。第三方依赖遵循各自的许可证，**禁止随项目再分发达梦驱动**。

## 开发与验证

| 命令 | 用途 |
| --- | --- |
| `pnpm typecheck`、`pnpm test` | 检查类型并运行测试 |
| `pnpm build` | 构建桌面端 |
| `pnpm verify:desktop "安装目录/ConnBase.exe"` | 用临时配置验证打包版首次启动、插件校验、JSON 格式化、SQLite 读写和重启后查询 |
| `pnpm build:sdk`、`pnpm verify:sdk` | 在 `dist-sdk/` 生成 SDK，或重新构建并验证 |
| `pnpm setup:plugins` | 下载并校验客户端锁定的官方插件。单独构建 Binlog 请看[独立插件开发](docs/独立插件开发.md) |
| `pnpm design:verify` | 重新生成并检查离线组件手册 |

开发第一个插件时，可以先从词频工具模板开始。以下命令在仓库根目录执行。

```sh
pnpm build:sdk
node dist-sdk/cli.cjs init my-tool
node dist-sdk/cli.cjs check my-tool
node dist-sdk/cli.cjs pack my-tool my-tool.cbp
```

将生成的 `my-tool.cbp` 导入桌面端，在工具箱输入 `one two one`。结果应显示 `one` 两次、`two` 一次。桌面和 SDK 只接受 `schemaVersion: "1.3"` 的清单，插件自身版本独立管理。清单中须用 `minAppVersion` 指定最低客户端版本。

## 文档

- 使用工作台可查阅 [Windows 使用指南](docs/ConnBase-使用指南.md)和 [Binlog 行级解析验证](docs/Binlog-行级解析验证.md)。
- 开发插件可查看 [manifest.json 清单规范](sdk/MANIFEST.md)、[JSON Schema](sdk/manifest.schema.json)、[SDK](sdk/README.md)、[本地开发与试跑](docs/本地工具.md)、[独立插件开发](docs/独立插件开发.md)和[插件规范 1.3](docs/PLUGIN_API_1_3.md)。
- 阅读源码可从[技术架构](docs/TECH_SPEC_CONNBASE.md)、[连接器与工具](https://github.com/KungFuBytes/ConnBase-Plugins)、[设计规范](docs/ConnBase-Design-System.md)和[离线组件手册](docs/ConnBase-Design-System.html)入手。
- 贡献代码前请阅读[贡献指南](CONTRIBUTING.md)。报告安全问题请参阅[安全说明](SECURITY.md)，不要公开凭据、连接配置、真实业务数据或未经脱敏的日志。

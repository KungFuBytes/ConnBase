# ConnBase 技术架构

ConnBase 在桌面端建立数据库连接、读取日志并运行插件。桌面打包版在全新配置中按应用内清单校验随附插件的 SHA-256 和驱动签名，全部验证通过后一次性安装。已有配置保持原样，源码开发模式使用手动导入。

本文说明工程实现与边界。**编写插件时以[插件开发规范 1.3](PLUGIN_API_1_3.md)为唯一接口依据。** 清单只接受 `schemaVersion` 为 `"1.3"` 的包。SDK 和桌面端分别验证同一份公开清单。内部的存储字段、IPC 消息和主进程类型不属于插件 API。

## 交付单元

| 单元 | 入口 | 职责 |
| --- | --- | --- |
| 桌面工作台 | [Electron 主进程](../src/main/index.ts)、[渲染进程](../src/renderer) | 负责连接、工作区、工具使用、模型调用及本机权限确认。 |
| 可选插件 | [连接器和工具](../examples/optional) | `pnpm setup:plugins` 从发行页下载并校验 12 个连接器和 4 个工具。源码开发模式下用户逐个导入 CBP，桌面启动时不扫描或安装这个目录。 |
| 开发 SDK | [SDK 说明](../sdk/README.md)、[构建脚本](../scripts/build-sdk.mjs) | `pnpm build:sdk` 在 `dist-sdk/` 生成独立 Node.js CLI，提供模板、校验、样本试跑与打包。 |

桌面工作台使用 Electron、React、TypeScript 和 Zustand。渲染进程通过 [preload](../src/main/preload.ts) 公开的有限接口请求主进程操作。公共 IPC 类型集中在 [ipc.ts](../src/shared/types/ipc.ts)。连接配置和数据库会话由桌面管理。

官方插件源码独立维护于 [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins) 和 [Gitee](https://gitee.com/chaolemen/connbase-plugins)。客户端通过 `plugins/` 子模块锁定源码提交，通过 [bundled-plugins.lock.json](../bundled-plugins.lock.json) 锁定已发布的插件包。SDK 由桌面项目维护，插件仓库使用锁定版本的发行 SDK。普通客户端构建不需要驱动签名私钥。

## 从用户动作到主进程

| 操作 | 页面与状态 | 主进程处理 |
| --- | --- | --- |
| 新建和测试连接 | [工作台](../src/renderer/components/workbench/WelcomeView.tsx)、[状态管理](../src/renderer/store/useAppStore.ts) | [连接注册表](../src/main/drivers/registry.ts)、[连接器源码](https://github.com/KungFuBytes/ConnBase-Plugins/tree/main/connectors)、[SSH 隧道](https://github.com/KungFuBytes/ConnBase-Plugins/blob/main/connectors/ssh/tunnel.ts) |
| 打开查询、对象或终端 | [工作区标签页](../src/renderer/components/workbench) | [IPC 处理](../src/main/ipc/registerHandlers.ts)、驱动和 [I/O](../src/main/io) |
| 安装、启停和运行插件 | [工具箱和扩展中心](../src/renderer/components/tools) | [工具 IPC](../src/main/ipc/toolHandlers.ts)、[插件宿主](../src/main/plugins/pluginHost.ts) |
| [代理与多跳](代理与多跳.md) | 同一环境内复用代理和 SSH，逐跳验证 | [网络配置与凭据](../src/main/storage/networkProfiles.ts)、[路由建立与回收](../src/main/drivers/networkPath.ts)、[代理传输](../src/main/drivers/proxyTransport.ts) |
| [同步工作台](同步工作台.md) | 加密文件和 WebDAV，预览后追加恢复，条件上传 | [快照与合并](../src/main/sync/snapshot.ts)、[预览与确认](../src/main/sync/service.ts)、[传输](../src/main/sync/transport.ts) |
| 使用模型或本机桥接 | ConnBase AI、MCP 与 CLI 设置 | [模型编排与工具](../src/main/agent)、[本机桥接服务](../src/main/mcp/localBridgeServer.ts) |
| 分配 MCP 客户端权限 | [签发令牌与发现工具](MCP客户端.md) | [客户端权限](../src/main/mcp/clientPolicy.ts)、[发现与调用](../src/main/mcp/discovery.ts)、[Windows 验收](../scripts/verify-mcp-clients-ui.mjs) |
| 停止 MCP 任务 | [取消通知与会话管理](PLUGIN_API_1_3.md#取消-mcp-工具调用) | [会话及在途请求](../src/main/mcp/mcpSessions.ts)、[stdio 排队和取消](../src/cli/index.ts)、[实库回归](../tests/mysqlAccessPaths.test.ts) |
| 调用插件的计算动作 | [逐项授权与参数预览](本地工具.md#分别授权同一插件的多个动作) | [动作契约与参数校验](../src/shared/utils/pluginActions.ts)、[发现与执行](../src/main/plugins/capabilities.ts)、[授权](../src/main/plugins/extensionGrants.ts) |
| 调用连接动作 | [选择角色、连接和数据范围](本地工具.md#按连接授权插件动作) | [会话授权与撤销](../src/main/plugins/toolBindings.ts)、[桥接目标校验](../src/main/mcp/localBridgeServer.ts)、[模型会话校验](../src/main/agent/orchestrator.ts) |

## 第三方工具信任

`publishers.ts` 分别验证作者签名和发行方签署的审核目录。桌面端通过主进程选择文件，也可在主窗口确认 HTTPS 直链。`catalogFeed.ts` 保存本机加密的订阅设置、在解锁时启动检查，锁定时取消。重复文件不写盘，新目录和手动导入共用验签、撤权和任务清理流程。`LocalToolStore` 在预览、提交、启用、核验和执行时检查当前策略。密钥与版本撤销会清除调用授权并关闭受影响的面板。格式与离线限制见[第三方签名与发行目录](PLUGIN_API_1_3.md#第三方签名与发行目录)。

## 本地安全

[AppStore](../src/main/storage/appStore.ts) 通过 [CryptoStore](../src/main/security/cryptoStore.ts) 使用随机密钥和 AES-256-GCM 加密工作台数据，文件头参与认证。工作台密钥和连接凭据必须使用 Electron `safeStorage` 保护。启用应用锁后，用 scrypt 从主密码派生的密钥额外加密工作台密钥。[模型与桥接配置](../src/main/agent/agentStore.ts)单独使用系统安全存储加密。系统安全存储不可用或遇到旧格式时拒绝读取，保留原文件。

[连接凭据模块](../src/main/storage/connectionVault.ts)通过 `savedSecrets` 仅向界面返回已保存的凭据字段名。测试或连接时，主进程核对目标后使用凭据。[访问控制](../src/main/security/access.ts)校验主窗口和主框架，并在异步业务执行前后检查锁定状态和会话是否变化。[应用锁](../src/main/security/lock.ts)负责断开连接、停止桥接和重载窗口。使用说明与保护边界见[本地安全](本地安全.md)。

## 插件生命周期

### 发现与可用性

[共享目录](../src/shared/plugins/catalog.ts) 只列出用户从本地安装的插件。安装记录和本机开关保存在用户数据目录的 `plugins/plugins.json`。页面通过相同的目录查找名称、类型、驱动、状态和依赖。驱动实现、客户端依赖和默认连接参数随签名 CBP 分发。底座提供会话、通用协议视图、授权和调度。

- `enabled` 表示用户选择的本机开关。`available` 还取决于兼容驱动和组合依赖。页面可用性只用于反馈，执行时主进程再次校验。
- 连接器通过独立入口创建适配器，连接配置记录插件标识和驱动。`connectorFor` 解析已保存连接。原连接器缺失时保留配置，由用户在「编辑连接」中重新选择同驱动的插件并保存。自定义报文协议走专用连接页和协议宿主，不能混入 SQL 驱动列表。
- Binlog 筛选器和分析插件分别依赖兼容 MySQL 的连接器，彼此独立。实际读取必须有活动的、具备日志读取权限的 MySQL 会话。
- 组合对每一步检查标识、精确版本和可用状态。`canCompose` 只接受独立 QuickJS 或 WebAssembly 计算工具。安装组合不会自动安装依赖，也不会取得数据库、网络或本机进程权限。

### 预览、确认和升级

1. 本地选择 CBP，或导入单个筛选器 JSON。主进程用 [localToolPackage](../src/main/tools/localToolPackage.ts) 和 [localToolExtension](../src/main/tools/localToolExtension.ts) 检查清单、声明、归档和摘要。打包逻辑见 [buildPackage](../src/main/tools/buildPackage.ts)。
2. 预览页显示标识、版本、运行方式、权限和依赖。安装确认引用已预览的内容。渲染进程不负责选择可执行代码路径。摘要用于核验内容一致性，不能用于证明发布者身份。
3. [本地插件存储](../src/main/tools/localTools.ts) 管理安装、更新、启停和卸载。更新时还需检查版本和能力兼容性。使用中的连接器需先断开。
4. 运行、刷新状态、停用、卸载和变更授权都要考虑进行中的请求。脚本宿主按请求标识和插件身份跟踪任务，用户取消或运行对象已失效时丢弃结果。升级后还要重新检查 AI 授权、程序绑定和组合依赖。

## 八种运行方式

清单用 `extension.runtime.type` 选择下表中的一种方式。桌面会将它转换为适合连接管理、筛选、计算或协议处理的内部记录。外部开发者无需构造内部记录。

| 运行方式 | 执行路径与边界 |
| --- | --- |
| `connector` | [驱动加载器](../src/main/plugins/drivers.ts)执行已验签归档中的独立 driver.cjs。默认连接字段和能力由插件声明，用户填写凭据。 |
| `binlog-filter` | [Binlog 插件](../src/main/plugins/binlogPlugin.ts) 对读取的一页事件应用声明式筛选条件。 |
| `binlog` | [脚本宿主](../src/main/plugins/scriptHost.ts) 使用指定的 MySQL 连接、文件和位置独立读页，向脚本提供当页公开字段。 |
| `quickjs` | [脚本执行器](../src/main/plugins/scriptRunner.ts) 在独立进程中的 [QuickJS 环境](../src/main/plugins/sandbox.ts) 执行计算，无桌面 IPC、文件和网络访问能力。 |
| `wasm` | 使用受限制的 WebAssembly 计算模块。宿主管理输入、内存限制和 UTF-8 输出。 |
| `pipeline` | 宿主按清单顺序运行各计算步骤，传入上一步结果转换得到的文本，最后一步保留原有结果类型。 |
| `protocol` | [协议宿主](../src/main/plugins/protocolHost.ts) 管理用户保存的端点、TCP 或 TLS 会话和收发确认。插件仅负责报文编码、解码。 |
| `stdio` | [本机程序执行器](../src/main/plugins/stdioRunner.ts) 调用用户明确绑定的可执行文件，通过标准输入输出完成单次请求。程序具有当前操作系统用户的权限。 |

通用计算入口位于 [ScriptRunner](../src/renderer/components/tools/ScriptRunner.tsx)，结果类型见 [pluginScript.ts](../src/shared/types/pluginScript.ts)。主进程校验文本、JSON 或表格结果，通用界面按数据渲染。只有明确声明自定义面板的插件才能在工作台标签或独立窗口中加载自己的 HTML。

### MySQL Binlog 的数据路径

[BinlogTab](../src/renderer/components/tools/BinlogTab.tsx) 将已安装工具的标识和版本、连接标识、文件、位置和页大小交给主进程。[宿主](../src/main/tools/binlog.ts)核验会话和能力，调用[连接器的日志读取实现](https://github.com/KungFuBytes/ConnBase-Plugins/blob/main/connectors/mysql/binlog.ts)。分析脚本同时可接收用户输入的文本，但不会得到连接对象、凭据、原始 `Info` 或 SQL 正文。SDK 样本中的 `events` 只用于离线验证算法，桌面执行时由主进程从数据源构造。

主进程可将事件页和分析结果一起返回，避免同次操作重复读取。重新分析时按原位置重新取一页。事件列表中的临时搜索只改变列表显示。日志详情仍可能包含敏感内容，不能把整个事件对象直接转发给脚本或模型。事件数与实际变更行数是不同的指标。

[连接器范围扫描](https://github.com/KungFuBytes/ConnBase-Plugins/blob/main/connectors/mysql/binlog.ts) 以单个文件和固定的结束位置为界，沿下一事件位置读取。每次扫描有独立的表映射，每页读前、读后核对会话与插件。MySQL 连接器汇总声明式筛选后的操作事件，跳过脚本执行，向界面发送数值进度和汇总。扫描以事件起始位置判断是否落在区间内，同一位置的一组事件不能拆开读取。导出时由主进程重新构建允许的字段，并用本次生成的对象别名替代库表名。

同一桌面进程最多同时运行 2 个扫描，每页最多 500 个事件，另读 1 个用于判断续页。每次最多接受 50,000 个事件，主进程在核验后检查 5 分钟时限。扫描按事件顺序处理一次，保留当前页、至多 1,024 个表映射和每个库表与操作的统计。取消时丢弃尚未核对的页面，出现日志缺口时不累计该页。相关证据和验证命令见 [Binlog 行级解析验证](Binlog-行级解析验证.md)。

### 需要用户决定的能力

- **工作台和浮窗**　[面板宿主](../src/main/plugins/panels.ts)按当前包、来源和授权筛选请求。[主窗口](../src/renderer/components/tools/PanelRoutes.tsx)打开本包声明的标签或让用户自行选择文件服务。每个文件页独立授权。[浮窗](../src/main/plugins/floatingWindow.ts)由主进程控制位置，沙箱拿不到系统指针和屏幕布局。详见[工作台联动与浮窗](PLUGIN_API_1_3.md#工作台联动与浮窗)。

- **自定义面板**　[面板宿主](../src/main/plugins/panels.ts)为工作台的 `WebContentsView` 和独立的 `BrowserWindow` 分别创建内存会话。[面板桥接](../src/main/plugins/panelPreload.ts)将 `panel.html` 放在隔离 iframe 内，只接受本插件的运行请求。[工作台组件](../src/renderer/components/tools/EmbeddedPanel.tsx)在切换标签、打开菜单或弹窗时隐藏面板，主进程拒绝隐藏面板的新请求。关闭、换包、停用或锁定时销毁实例、取消请求并丢弃迟到结果。
- **面板语言和资源**　[显示层](../src/shared/plugins/localization.ts)按完整语言键从原始清单生成译文，连接角色、选项值、包身份和权限保持不变。主进程向存活面板推送环境变更。[资源服务](../src/main/plugins/panelAssets.ts)为每个面板分配随机地址和独立会话，只从核验过的内存文件响应 GET。关闭时注销。全屏请求由[主进程](../src/main/plugins/panelFullscreen.ts)检查窗口、焦点、可见性与授权。
- **连接草稿**　[主进程](../src/main/plugins/panelEdits.ts)按来源面板、连接修订和驱动包核验一次性标识。[主窗口](../src/renderer/components/tools/PanelConnectionEdits.tsx)独占连接选择，插件只获得字段描述。[连接编辑器](../src/renderer/components/connection/ConnectionModal.tsx)保留真实原记录以核对凭据范围。测试和保存前再次核验草稿，关闭、锁定或撤权会清理关联请求。
- **面板与 AI**　[主进程](../src/main/plugins/panelAi.ts)按面板实例保管问题清单及快照。主窗口按当前标签取得标题，点击后按生成批次复核，再展示实际发送内容。[模型调用](../src/main/agent/orchestrator.ts)核对模型和隐私设置，拒绝同时传入连接、其他授权或执行模式。Ask 不列出工具，Agent 只接受同一插件另行授权的计算入口。撤权或关闭会终止关联请求。
- **模型工具**　[授权记录](../src/main/plugins/extensionGrants.ts) 绑定具体插件身份。只有用户授权的计算工具及组合可以注册给模型。每轮生成工具列表，调用前再检查授权和依赖。独立动作接受声明的参数。连接动作还需另行确认角色、会话与数据范围，全部目标都必须在当前会话授权内。模型不能改写目标。执行结果可能发送给模型服务。撤销授权后已有会话不能继续调用该工具。
- **本机程序**　用户通过系统文件选择器手动绑定并确认。插件包不能指定程序路径或携带本机可执行文件，调用前会核验程序摘要。绑定的程序拥有操作系统用户权限，不能套用 QuickJS 的隔离假设。
- **网络请求**　协议插件由用户指定目标端点，可修改端口，TLS 由清单固定。宿主展示实际发送字节供核对，单个连接按次处理请求与应答。取消或超时会断开当前连接。

## 开发和验收

按[安装说明](../README.md#从源码安装)克隆含插件子模块的客户端。推荐 Node.js 24 和 pnpm 12.29.0。在客户端仓库根目录执行下列命令。独立构建和签名流程见[独立插件开发](独立插件开发.md#签名与安装权限)。

```sh
pnpm install --frozen-lockfile
pnpm setup:plugins
pnpm typecheck
pnpm test
pnpm verify:sdk
pnpm build
```

桌面构建后可运行下列交互检查。它们使用临时用户目录。测试打包后的 Windows 客户端时，可将 `CONNBASE_TEST_EXE` 设为 `ConnBase.exe` 的绝对路径。

| 命令 | 覆盖内容 |
| --- | --- |
| `node scripts/verify-plugins.mjs` | 源码开发模式首次启动的空列表、手动导入连接器和工具、新建连接、启停和重启后的状态。 |
| `node scripts/verify-script-ui.mjs` | 从 CBP 导入词频工具，输入样本文本并核对表格。 |
| `node scripts/verify-extensions-ui.mjs` | WebAssembly、组合、AI 授权和撤销、独立窗口和工作台面板、主题与焦点切换、隐藏和关闭、本机回环协议测试及绑定程序。找不到示例程序时需安装 Go。 |
| `node scripts/verify-panel-storage-ui.mjs` | 两个独立工具包、单独授权、重启恢复、后台拒绝、撤销、独立窗口删除设置和损坏文件保护。可设置 `CONNBASE_TEST_EXE` 指向 Windows 开发包。 |
| `node scripts/verify-panel-events-ui.mjs` | 先执行 `pnpm run build`，可设置 `CONNBASE_TEST_EXE` 指向 Windows 开发包。用隔离配置和签名 SQLite 实测五类授权、查询和导出、离线模型错误、插件安装与停用、脱敏、撤销和关闭清理。 |
| `node scripts/verify-panel-clipboard-ui.mjs` | 先执行 `pnpm run build`。可通过 `CONNBASE_TEST_EXE` 指定 Windows 开发包。在一次性配置中替换系统剪贴板读写与对话框答复，实测焦点、键盘、独立窗口、撤权、后台拒绝和原生 PNG 解码。 |
| `node scripts/verify-panel-files-ui.mjs` | 先执行 `pnpm run build`。可通过 `CONNBASE_TEST_EXE` 指定 Windows 开发包。在临时目录用真实文件、预设的文件对话框答复和 Chromium 拖放事件核对键盘多选、二进制分块、取消、空文件、文件夹展开、明暗主题及撤权。 |
| `node scripts/verify-panel-network-ui.mjs` | 先执行 `pnpm run build`。需 OpenSSL，路径可用 `CONNBASE_TEST_OPENSSL` 指定。支持 `CONNBASE_TEST_EXE`。临时配置内模拟 DNS 与原生对话框答复，将请求路由到一次性本机 HTTPS 服务，验证真实 TLS、证书不符、私有地址、重定向、跨域、取消、隐藏与撤权。 |
| `node scripts/verify-panel-browser-ui.mjs` | 先执行 `pnpm run build`，可设置 `CONNBASE_TEST_EXE`。隔离配置中模拟插件授权提示和系统浏览器调用，实测 ConnBase 确认窗口、键盘取消、拒绝弹窗与表单外发、跨站点授权、长网址、撤权、关窗与明暗主题。 |
| `node scripts/verify-renderer-preview.mjs` | 构建后用独立的 Chromium 验证浏览器预览可在没有 Electron 的环境切换工作台和扩展中心。 |
| `node scripts/verify-panel-workspace-ui.mjs` | 先执行 `pnpm run build`，可设置 `CONNBASE_TEST_EXE`。隔离工作区验证入口和标题、浮窗聚焦、拖动停靠、重启、撤权和主题。系统指针采样与权限确认答复由测试提供。另用 `node scripts/verify-virtual-files-ui.mjs` 检查新标签的文件授权隔离。 |
| `node scripts/verify-virtual-files-ui.mjs` | 先执行 `pnpm run build`。临时签名的独立宿主安装文件柜，连接本机随机端口的内存服务。模拟系统确认答复，实测分页、图片、读写、冲突、目录操作、键盘、明暗主题、小窗口和独立撤权。 |
| `pnpm demo:binlog` | 启动本机模拟 MySQL 服务和临时桌面配置，供手动检查文件、分页和筛选。 |

自动化检查会替代部分系统文件选择器和确认弹窗，实际分发前应人工核对原生确认内容。请勿使用共享业务库运行自动化测试。

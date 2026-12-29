# ConnBase SDK 1.3

在 Node.js 22.12 或更高版本的命令行中进入解压后的 SDK 目录。无需 ConnBase 源码、数据库、安装 npm 依赖或登录。推荐使用 Node.js 24。用 UTF-8 保存文件。

编写或修改 `manifest.json` 前，先看[插件清单规范与示例](MANIFEST.md)和 [JSON Schema](manifest.schema.json)。清单内声明工具的目标和权限、驱动提供的能力，以及自定义协议适配的设备型号。

## 写一个插件

```sh
node cli.cjs init word-count
node cli.cjs check word-count
```

打开 word-count/manifest.json，改成自己的唯一 id、名称、版本和说明。打开 word-count/index.mjs，实现命名导出的同步函数 run。可以把整个文件替换成下面这个例子。

```js
export function run({ text }) {
  return { type: "json", value: { characters: [...text].length } }
}
```

在 SDK 目录新建 input.json，写入 `{"text":"连接✨"}`。试跑的结果应含 `"characters": 3`。

```sh
node cli.cjs run word-count input.json
node cli.cjs pack word-count word-count.cbp
node cli.cjs check word-count.cbp
node cli.cjs run word-count.cbp input.json
```

check 和 pack 校验包的结构、字段、权限、摘要和适用的驱动签名，均不执行插件源码。run 才会载入模块并校验返回值。pack 不覆盖同名输出，新版请递增版本并使用新的文件名。

所有插件使用 `schemaVersion: "1.3"`，以 `minAppVersion` 声明最低客户端版本，例如 `2.0.0-beta.4`。校验、打包允许面向更高版本。试跑前请核对客户端版本。运行配置写入 `extension.runtime`。只有声明式日志筛选器（binlog-filter）可以直接导入 JSON，筛选条件写在 `runtime.filter`。数据库驱动包（connector）需要独立的 `driver.cjs`、`profile` 声明和受信任的 Ed25519 签名。

## 签署第三方工具包

仅用于免费开源的 `kind: "tool"` 工具。先用普通模板完成本地开发和试跑。准备分发时，在 SDK 解压目录运行 PowerShell。只为首次签名生成一次密钥。私钥文件应放在项目外、仅当前作者有读取权限的目录，妥善备份。严禁提交到仓库或随包上传。

```powershell
node cli.cjs init my-tool --panel-state
$env:CONNBASE_PUBLISHER_KEY = Join-Path $HOME 'my-tool-author.pem'
node cli.cjs publisher-key $env:CONNBASE_PUBLISHER_KEY
```

命令只输出 `keyId`。已有密钥时设置同一环境变量，运行不带路径的 `node cli.cjs publisher-key` 查看指纹。修改 `my-tool/manifest.json`，填写独立的 `id`、`author` 和 [publisher](MANIFEST.md#第三方工具签名)，示例中的指纹与仓库都需要换成实际值。

```powershell
node cli.cjs pack my-tool my-tool-1.0.0.cbp
node cli.cjs check my-tool-1.0.0.cbp
Remove-Item Env:CONNBASE_PUBLISHER_KEY
```

将完整 CBP、命令输出的 SHA-256、源码版本和开源许可交给审核方，另行核对公钥指纹。`check` 能验证原包签名，不能证明仓库归属或审核状态。审核方生成[独立签名的发行目录](README.md#审核与撤销)，用户在扩展中心先导入或订阅目录，再导入 CBP。更新时递增工具版本，保持作者、密钥和仓库不变，重新签名和审核。

## 审核与撤销

仅发行维护者执行。作者无需获得发行私钥。维护者应独立验证作者身份与仓库控制权，检查对应提交、再分发许可、权限和原包内容。以下命令在隔离签名环境执行。`CONNBASE_CATALOG_SIGNING_KEY` 指向与桌面内置发行公钥配对的 Ed25519 私钥文件，无需将其放入 SDK 或提交到服务器。

新建 UTF-8 文件 `review.json`。将示例摘要替换为实际核准的 64 位小写十六进制 SHA-256。包和前序目录的相对路径以计划文件所在目录为准。

```json
{
  "serial": 1,
  "previous": "",
  "packages": [{"file": "my-tool-1.0.0.cbp", "sha256": "<核准的原包摘要>"}],
  "revokedKeys": [],
  "revokedVersions": []
}
```

```powershell
node cli.cjs catalog-sign review.json release-1.cbtrust
node cli.cjs catalog-check release-1.cbtrust
```

下一期 `serial` 加一，`previous` 指向前一期签名目录，计划中只填新增内容。`packages` 可以为空。撤销某个版本时在 `revokedVersions` 添加 `{"id":"yourname.format","version":"1.0.0"}`，撤销整把密钥时将完整 `keyId` 加入 `revokedKeys`。旧记录和撤销会自动带入，原文件不会被覆盖。新一期可单独分发给用户。密钥丢失或被撤销后，使用新密钥和新插件标识重新审核。请维护唯一的发行序列，避免分叉。

### 提供可订阅的目录

1. 用 `catalog-check` 验证新一期文件。在独立渠道发布期号和摘要，供初次订阅者核对。签名密钥、审核计划和未公开的原包留在审核环境。
2. 将已签名的原始文件原子替换到固定的 HTTPS 地址，例如 `https://downloads.example.org/connbase/publishers.cbtrust`。不同镜像需提供完全相同的字节。仅提供目录文件不会让该站点成为签名机构。
3. 确保匿名 GET 直接返回 HTTP 200，文件不超过 4 MiB，关闭动态压缩和登录跳转。不要在路径、查询串或片段中放置凭据。使用小写主机名及字母、数字、点、下划线、连字符、波浪号和斜杠组成的路径。客户端检查超时为 25 秒。
4. 用户在「扩展中心 → 发行目录」确认订阅后，客户端用内置发行公钥验签。后续文件必须累积保留历史审核和撤销记录，已核验的相同文件不会重复导入。

## 开发连接器

需要区域、租户、认证令牌等连接参数时，请用 [profile.fields 声明表单](MANIFEST.md#连接器表单与凭据)。桌面端负责显示与校验。签名驱动通过 `DriverLogin.driverOptions` 读取普通参数，通过 `DriverLogin.driverSecrets` 读取本次连接需要的凭据。

桌面主进程负责建立代理和 SSH 路由。数据库驱动使用本次登录提供的目标端点，无需读取网络配置。`DriverLogin` 不包含路由引用和代理凭据。SSH 连接器提供共享会话时需声明 `ssh.shared-tunnel`。

如需在连接前获取服务参数，使用 [profile.actions 声明表单操作](MANIFEST.md#连接器表单操作)。通过 `node cli.cjs check connector.cbp` 检查允许回填的字段，在桌面端核对原值和新值，再应用到表单。

需要验证码、账号选择或人工确认时，请声明 [connection.input 能力](MANIFEST.md#连接时交互验证)，在适配器的 `connect` 中逐个等待用户回答。回答仅限本次验证，不应记录或保存。

签名驱动与沙箱工具使用不同入口。驱动包携带自己的协议实现和依赖，在桌面主进程中运行，具有本机用户权限并接触连接凭据。**签名验证来源和完整性，不提供沙箱隔离。** 开发新报文协议可直接使用下表中的 `--protocol` 模板，无需签名密钥。

在自己的 TypeScript 项目中完整保留 SDK 的 `shared/` 目录，从 `./sdk/driver` 导入 `DriverModule`、`SqlAdapter` 和 `assertReadOnlySql` 等接口及辅助函数，从 `./sdk/binlog` 导入 `BinlogReader` 和 `BINLOG_READER`。SDK 不包含数据库客户端库。连接器开发、单独构建和签名流程见[独立插件开发](../docs/独立插件开发.md)。

## 选择模板

每个命令会新建一个目录。下面的模板只将清单、声明的固定入口、面板、清单列出的资源和自动生成的 checksums.json 打入 CBP。普通插件入口与面板各限 64 KiB，无资源的普通 CBP 限 256 KiB，带资源的面板包限 4 MiB。签名驱动入口限 15 MiB，驱动包限 16 MiB。WAT、Go 源码和本机可执行文件都不会打入 CBP。

| 命令 | 用途 | 如何试跑 |
| --- | --- | --- |
| `node cli.cjs init words` | QuickJS 词频统计 | `node cli.cjs run words input.json` |
| `node cli.cjs init sampling --query-data` | 当前表单次只读抽样 | 打包导入后在「工具快照」选择「实时只读查询」，勾选一列 |
| `node cli.cjs init field-check --bound-tool` | 绑定到指定连接的字段核对 | 在工具箱选择或新建连接，选择表和列后授权 |
| `node cli.cjs init inspector --routine-info` | 函数和存储过程标识 | 在侧栏右击例程，核对库、命名空间和参数类型后授权 |
| `node cli.cjs init planner --estimated-plan` | 预计执行计划 | 在工作台选择连接和默认库，输入只读 SELECT 并逐次核对 SQL |
| `node cli.cjs init stats --workbench` | 工作台标签和结果视图 | 打包导入后按 Ctrl+K 搜索「字符统计」，或勾选查询结果行，在「插件视图」选择「列值统计」 |
| `node cli.cjs init event-count --binlog` | MySQL 事件分析 | 使用下文的 events.json |
| `node cli.cjs init upper --wasm` | WebAssembly 英文大写转换，提供 WAT 和已编译模块 | `node cli.cjs run upper input.json` |
| `node cli.cjs init panel --panel` | QuickJS 字词统计，附 panel.html | `node cli.cjs run panel input.json` 试算，桌面端查看面板 |
| `node cli.cjs init settings --panel-state` | JSON 格式化，可保存缩进宽度 | 在桌面端单独授权「面板存储」，重启验证设置 |
| `node cli.cjs init monitor --observe` | 工作区动态 | 分别授权和订阅连接、查询、传输、模型或插件事件 |
| `node cli.cjs init note --clipboard` | 剪贴便签 | 独立授权，逐次确认粘贴纯文本、复制文本或 PNG 图片 |
| `node cli.cjs init transfer --files` | 文件分块复制 | 多选或拖入文件夹，分块另存，验证取消和撤权 |
| `node cli.cjs init repo --network` | 公开仓库概览 | 逐次确认 HTTPS 请求，处理取消和撤权 |
| `node cli.cjs init links --browser` | 项目主页 | 展示完整网址，确认后用系统浏览器打开 |
| `node cli.cjs init notes --workspace` | 工作便笺 | 打开子面板、脚本工作台、置顶浮窗和文件服务选择框 |
| `node cli.cjs init chart --panel-resources` | 行长分析 | 中英文切换、包内资源、按需加载和面板全屏 |
| `node cli.cjs init draft --connection-draft` | 连接调整助手 | 主窗口选择连接，按字段说明预填编辑草稿 |
| `node cli.cjs init batch --panel-ai` | 批次耗时分析 | 工作台推荐问题、快照预览、同插件计算和追问 |
| `node cli.cjs init metrics --actions` | 样本指标 | [按动作分别授权 AI、MCP 和 CLI](#试跑计算动作)，校验数组、枚举和嵌套对象 |
| `node cli.cjs init bound --bound-actions` | 连接数值统计 | [试跑连接动作](#试跑连接动作)，按角色、目标和入口分别授权 |
| `node cli.cjs init manual --file-library` | 独立文件服务 | [无连接试用](#试用独立文件服务) |
| `node cli.cjs init filebox --filesystem` | 文件柜 | 启动临时服务，验证两个提供方的分页、内容和版本检查。 |
| `node cli.cjs init echo --protocol` | RESP 消息编解码 | 使用下文的离线样本 |
| `node cli.cjs init pipeline --pipeline` | 英文大写转换后统计词频 | 在桌面端安装同来源、指定版本的 upper 和 words，再运行组合 |
| `node cli.cjs init reverse --stdio` | 通过本机 Go 程序倒序文本 | [审查源码、编译、绑定](#运行本机程序示例)，核对身份与任务进度 |

保留示例标识可以直接测试组合。改名后需同步修改组合的 steps，每步必须指定不同的插件和确切版本。不需要内置 AI 时将 `extension.ai` 改为 `false` 并移除 `permissions` 中的 `ai:tool`。面板和 AI 权限同时出现时，`ui:panel` 排在 `ai:tool` 前面。

## 试跑多个视图

执行 `node cli.cjs init stats --workbench` 和 `node cli.cjs pack stats stats.cbp`。将 `{"text":"第一行\n第二行","view":{"id":"lines","slot":"workbench"}}` 保存为 `input.json`，执行 `node cli.cjs run stats.cbp input.json`，应返回「文本行数 2」。改用 `characters` 可统计字符数。`view` 的标识和类型必须同时匹配[清单](MANIFEST.md#工作台标签和结果视图)。命令行只使用提供的样本，桌面端每次向结果视图发送数据都要确认。

再将 `{"text":"{\"kind\":\"task\",\"source\":\"example.cell-stats\",\"result\":{\"type\":\"text\",\"text\":\"字符数 7\"}}","view":{"id":"report","slot":"task"}}` 写入 `input.json` 并运行同一条命令，输出为两列、一行的表格。此示例接收自己的结果。修改插件标识时，一并更新 `source` 和 `index.mjs` 中的来源检查。

## 试跑计划工具

运行 `node cli.cjs init planner --estimated-plan` 和 `node cli.cjs pack planner planner.cbp`。用 `node cli.cjs check planner.cbp` 核对 `plans:read` 和角色能力。安装后在工作台按 Ctrl+K 搜索「执行计划分析」，选择连接和默认库，授权后输入查询并运行。宿主会列出实际提交的估算语句。只在确认后获取计划。

离线试跑时，在 `request.json` 中写入以下测试输入。运行 `node cli.cjs run planner.cbp request.json`，应返回带 `mode`、`sql` 和 `timeoutMs` 的 JSON。命令行不会连接数据库或自动执行 SQL。

```json
{"text":"{\"kind\":\"planRequest\",\"role\":\"planner\",\"driver\":\"sqlite\",\"text\":\"SELECT id FROM orders\",\"limits\":{\"maxTimeoutMs\":15000,\"maxSqlBytes\":8192,\"maxRows\":128,\"maxPlanBytes\":16384}}"}
```

## 按角色绑定已有连接

运行 `node cli.cjs init field-check --bound-tool`，编辑生成的清单和入口，再运行 `node cli.cjs check field-check` 和 `node cli.cjs pack field-check field-check.cbp`。在「扩展中心」导入，进入「工具箱」或从工作台的连接右键菜单打开，逐个角色选择并授权。可在工具页面撤销授权。

每次运行按 [绑定声明](MANIFEST.md#需要已有连接的工具)生成输入。QuickJS 用 `JSON.parse(text)` 读取 `BoundToolInput`，Wasm 普通运行时收到同样的 JSON 文本，工作台运行时先解码外层对象，再解析其中的 `text`。输入含 `kind: "connections"`、用户输入 `text` 及按声明顺序排列的 `connections`。按 `role` 区分各项，行值按 `columns` 的顺序排列。客户端不会把连接 ID、凭据、库表名称、驱动句柄或授权令牌交给工具。SDK 命令行只能用自行提供的文本模拟，无法读取桌面授权。

## 申请一次表格查询

在 SDK 目录运行 `node cli.cjs init sampling --query-data` 和 `node cli.cjs pack sampling sampling.cbp`。导入桌面端后，从未筛选的表格发起。模板只使用普通 QuickJS 输入，`targets` 和 `permissions` 为空。操作由用户发起，插件自行调用 `run` 不会获得查询权限。

主进程单独调用两次 `run({text})`，按 JSON 解析 `text`。两次之间不保留状态。

1. 收到 `{"kind":"queryData","phase":"plan","columns":["c1"],"maxRows":20}`。别名按用户所选列在表格中的顺序编号。返回 `{type:'json',value:{queryData:'SELECT c1 FROM current_table ORDER BY c1 DESC LIMIT 10'}}`。
2. 宿主解析后重新生成 SQL。用户确认后读取，成功时传递例如 `{"kind":"queryData","phase":"result","columns":["c1"],"rows":[[47],[11]]}`。按返回的列顺序处理数据，输出标准文本、表格或 JSON。

只允许 `SELECT c1[, c2 ...] FROM current_table [WHERE c1 IS [NOT] NULL] [ORDER BY c1 ASC|DESC] LIMIT n`。可选择已授权别名的子集，别名不得重复。判空和排序各最多使用一个本次输出列。行数为正整数，上限由用户指定且不超过 200。不能使用星号、原名、分号、注释、联表或子查询。声明最长 1024 个字符，最多 32 列，结果 JSON 上限 64 KiB。

## 从桌面端调用已安装的插件

SDK 的 `node cli.cjs run` 用于离线样本试跑。实际调用由 ConnBase 底座统一管理，插件无需安装额外服务或命令。将打包好的插件导入桌面端，独立工具在「扩展中心 → 已安装 → 调用权限」分别授权。连接工具在「工具箱 → 连接动作授权」确认每个目标。

- 未声明计算动作的独立 QuickJS、Wasm 工具和组合工具只接收 `text`。内置 AI 还需 `extension.ai: true` 和 `ai:tool`。它无需开启桥接。
- MCP 与 CLI 需要桌面端持续运行并开启本机桥接。为每个 MCP 客户端创建单独令牌，勾选所需连接和工具。CLI 使用独立令牌。MCP 调用 `tools/list` 查看可用工具，按需加载时用 `connbase_plugin_list`、`connbase_plugin_tools` 和 `connbase_plugin_call`。CLI 用插件 ID，声明多个动作时还需指定动作 ID。

例如使用上表 `--wasm` 模板的默认标识，安装并授权 CLI 后运行以下命令。`run --json` 输出带 `type` 的结果对象。

```sh
connbase plugin list --json
connbase plugin run example.uppercase --text "hello" --json
```

Binlog 分析脚本可通过 MCP 或 CLI 分析已连接 MySQL 的一页事件元数据。参数和权限限制见[底座调用权限](../docs/PLUGIN_API_1_3.md#底座调用权限)。

## 试跑计算动作

在解压后的 SDK 中用 PowerShell 运行以下命令。示例[样本指标](../examples/sdk/actions/manifest.json)提供 `summary` 和 `exceed` 两个动作。检查结果里的 `toolActions` 会逐个列出它们的参数和入口。离线试跑用文件指定动作和参数，文件请用 UTF-8 无 BOM 或以下纯 ASCII 内容。

```powershell
node cli.cjs init metrics --actions
node cli.cjs check metrics
'{"action":"summary","arguments":{"samples":[10,15,20,35],"unit":"ms"}}' | Set-Content -Encoding ascii call.json
node cli.cjs run metrics call.json
node cli.cjs pack metrics actions.cbp
```

预期得到 4 个样本、均值 20、最大值 35，单位 ms。导入 `actions.cbp`，在「调用权限」单独允许 CLI 的「汇总样本」。启用桌面端本机桥接后运行以下命令。桌面 CLI 用 `--action` 选择动作，标准输入只放参数对象。

```powershell
connbase plugin list --json
'{"samples":[10,15,20,35],"unit":"ms"}' | connbase plugin run example.batch-stat --action summary --stdin --json
```

此时列表只应列出该插件的 `summary`。再为 CLI 授权「筛选超限值」，把动作改为 `exceed`，传入 `{"samples":[1,2,3,4],"rule":{"operator":"gte","threshold":3}}`，预期得到 `[3,4]`。声明与限额见[计算动作](MANIFEST.md#计算动作)。

## 试跑连接动作

在 PowerShell 生成[连接数值统计](../examples/sdk/bound-actions/index.mjs)。`check` 返回的 `boundActions` 会展示每个动作需要的角色。离线运行只验证脚本对模拟数据的处理，不能接入工作台连接。用 `text` 提供模拟的 `BoundActionInput`。

```powershell
node cli.cjs init bound --bound-actions
node cli.cjs check bound
$sample = '{"kind":"connections","action":"summary","arguments":{},"connections":[{"role":"source","rows":[[10],[20]]}]}'
@{text=$sample} | ConvertTo-Json -Compress | Set-Content -Encoding ascii sample.json
node cli.cjs run bound sample.json
node cli.cjs pack bound bound-actions.cbp
```

预期返回数量 2、总和 30。要实测宿主授权，请导入包，在工具箱为「样本」选择兼容的在线连接、表和数值列，确认最大行数。再单独授权 CLI 的「数值汇总」。打开本机桥接，运行 `connbase plugin list --json`，核对当前连接的 `target`。使用工具箱显示的命令，以标准输入传 `{}`。断开后旧目标立即失效。完整契约见[连接动作](MANIFEST.md#连接动作)。

## 让面板记住设置

执行 `node cli.cjs init settings --panel-state`，再执行 `node cli.cjs pack settings settings.cbp`。导入后，在「JSON 缩进 → 调用权限」中授权「面板存储」。选择 4 个空格，点击「保存设置」并重启。再次打开时应恢复缩进宽度，输入和结果均为空白。点击「删除设置」恢复 2 个空格并移除已存值。

示例的 `panel.html` 演示了就绪通知、读取、写入和删除。仅存放必要的显示偏好。不要保存连接凭据、令牌、查询内容或用户数据。撤销存储权限会关闭面板，已保存的偏好会保留。更换包或版本后必须重新授权，新版本不能读取原包设置。

## 从工作台发起 AI 会话

依次执行 `node cli.cjs init batch --panel-ai`、`node cli.cjs check batch` 和 `node cli.cjs pack batch batch.cbp`。导入插件，单独授权「AI 会话与推荐问题」。在面板里点击「分析快照」，或更新推荐后按 `Ctrl+L`。可先核对数据再返回编辑。试用子面板时另授权「工作台标签」。试用计算时另授权「ConnBase AI」，选择支持工具调用的模型。见[面板代码](../examples/sdk/panel-ai/panel.html)和[调用约束](../docs/PLUGIN_API_1_3.md#面板发起-ai-会话)。

## 提交连接编辑建议

执行 `node cli.cjs init draft --connection-draft`、`node cli.cjs check draft` 和 `node cli.cjs pack draft draft.cbp`。在桌面导入，授权「预填连接编辑」，用一条已保存的测试连接试用。核对[示例代码](../examples/sdk/connection-draft/panel.html)中的两次用户操作和[字段约束](../docs/PLUGIN_API_1_3.md#预填已保存的连接)。

## 打包多语言面板

运行 `node cli.cjs init chart --panel-resources`，再执行 `node cli.cjs check chart` 和 `node cli.cjs pack chart chart.cbp`。在扩展中心导入后，打开面板，输入几行文字并点击「比较行长」。切换插件语言或主题，确认图表和输入仍保留。进入「调用权限」授权「面板全屏」后，再点击面板内的全屏按钮。

[示例清单](../examples/sdk/panel-resources/manifest.json)列出所有资源和翻译键。[面板代码](../examples/sdk/panel-resources/panel.html)展示如何读取词典、导入绘图脚本以及处理全屏授权。参考[面板环境与资源](../docs/PLUGIN_API_1_3.md#面板环境与资源)。

## 打开子面板与浮窗

用 `node cli.cjs init notes --workspace` 生成[工作便笺](../examples/sdk/workspace/panel.html)，执行 `node cli.cjs check notes` 和 `node cli.cjs pack notes notes.cbp`。在桌面导入后，进入「调用权限」，分别授权「工作台标签」「置顶浮窗」或「打开文件服务」。示例仅在内存中保留输入。

下列三个操作分别需要 `workspace:tabs`、`workspace:floating` 和 `workspace:files`。将发送放进各自按钮的点击事件。面板接收消息时必须核对 `event.source === parent`、回复的类型和请求标识。`connbase.ready` 里的 `surface.kind`、`surface.viewId` 和可选的 `surface.context` 用于初始化。切换标签后接到重复通知时保留已有输入。

```js
function send(id, command) {
  parent.postMessage({type:'connbase.workspace', id, ...command}, '*')
}
tabButton.onclick = () => send('tab', {op:'openPanel', viewId:'lines', context:note.value})
pinButton.onclick = () => send('pin', {op:'openFloating', viewId:'count', width:440, height:294})
filesButton.onclick = () => send('choose', {op:'openFiles'})
```

`viewId` 只接受本包 `slot: "workbench"` 的入口。每个入口分别有一个自定义标签、脚本工作台和浮窗，再次打开保留已输入的内容。`context` 限 4096 UTF-8 字节，不放凭据。选择文件服务和浏览授权都由用户在主窗口完成。查看 [WorkspaceCommand 和 WorkspaceReply](index.d.ts) 及[工作台联动与浮窗](../docs/PLUGIN_API_1_3.md#工作台联动与浮窗)。

## 试用独立文件服务

用 `node cli.cjs init manual --file-library` 创建[离线资料库](../examples/sdk/file-library/driver.cjs)。在包含 `cli.cjs` 的目录执行下列命令，无需数据库、网络服务和签名密钥。

```sh
node -e "const c=new AbortController(), id={providerId:'manual'}, f=require('./manual/driver.cjs').createFilesystem(id,c.signal); f.list({...id,uri:'manual://guide/',limit:100},c.signal).then(console.log).finally(()=>c.abort())"
```

应看到 `开始使用.txt`。桌面安装仍需受信任的驱动签名。安装后从工作台「文件服务」打开「入门手册」，确认授权再打开或下载文件。插件的单次授权随标签页结束。见[独立服务声明](MANIFEST.md#纯独立文件服务)。

## 试用文件服务模板

```sh
node cli.cjs init filebox --filesystem
node filebox/demo.cjs
```

服务只在 `127.0.0.1:8426` 监听，所有示例文件保存在内存中，按 Ctrl+C 退出即清空。请勿放入真实资料。运行示例无需数据库和凭据。另开终端，在同一目录用 Node.js 读取第一页。

```sh
node -e "const d=require('./filebox/driver.cjs').createAdapter({},'127.0.0.1',8426,false); d.filesystems.work.list({providerId:'work',connectionId:'demo',uri:'box://work/',limit:10},new AbortController().signal).then(console.log)"
```

第一页返回 `docs` 和 `notes.txt`，继续使用 `nextCursor` 读取 `mark.png`。`work` 可读写、上传和下载，`reference` 允许浏览、预览和下载。参照[清单](MANIFEST.md#文件服务声明)、[请求协议](../docs/PLUGIN_API_1_3.md#虚拟文件服务)和[示例驱动](../examples/sdk/filesystem/driver.cjs)接入实际远端。

### 验证分块上传和下载

在 `work` 中上传一个超过 4 MiB 的测试文件，下载到另一个目录并核对字节。再试一次中途取消，确认原文件保留。切到 `reference`，应当可以下载 `guide.txt`，看不到上传入口。

示例服务最多同时暂存 4 份上传，每份最多 64 MiB，闲置 2 分钟后回收。内存示例仅适合本地验证。对接真实存储时，按[分块协议](../docs/PLUGIN_API_1_3.md#大文件分块传输)逐块处理，提交时原子核对目标版本。

对连接器目录执行 `check` 或 `pack` 需要通过 `CONNBASE_SIGNING_KEY` 指向受信任签发方的密钥。开发者无需密钥即可执行上面的本机示例。`demo.cjs` 是独立的开发服务，不进入 `.cbp`，示例也不附带签名私钥。在桌面源码仓库执行 `pnpm run build` 和 `node scripts/verify-virtual-files-ui.mjs` 可运行一次完整桌面测试。该脚本使用临时签名、独立信任配置和随机端口，不改变正式安装。

## 打开项目主页

执行 `node cli.cjs init links --browser`、`node cli.cjs check links` 和 `node cli.cjs pack links links.cbp`。导入后打开「项目主页 → 调用权限」，只授权 GitHub，在面板里选择项目并核对网址。先试着取消，再确认打开。切到 Gitee，核实另一个站点仍需要授权。

示例通过本地表单发起打开请求，不读取网页。每个来源分别授权，浏览器登录状态也不会传回面板。完整清单和消息格式见[在系统浏览器打开网页](../docs/PLUGIN_API_1_3.md#在系统浏览器打开网页)。

## 请求公开仓库信息

执行 `node cli.cjs init repo --network`、`node cli.cjs check repo` 和 `node cli.cjs pack repo repo.cbp`。导入后在「公开仓库概览 → 调用权限」单独授权 `https://api.github.com`，打开工作台面板，选择仓库并点击「获取概览」。核对完整网址后确认或取消。仅请求公开数据，无需账号或令牌。

示例的 `repo/panel.html` 展示发送、取消、撤权、丢弃过时响应和校验返回内容。详见[面板受限联网](../docs/PLUGIN_API_1_3.md#面板受限联网)。

## 选择和分块保存文件

执行 `node cli.cjs init transfer --files` 和 `node cli.cjs pack transfer transfer.cbp`。导入后在「文件分块复制 → 调用权限」分别授权「读取文件」和「保存文件」。打开面板，选择本地测试文件或拖入一个测试文件夹，点「另存为」，选择新位置，核对字节数。取消测试时请使用临时目标，确认原文件内容不变。

`transfer/panel.html` 展示按块读取、等待写入确认、完成和清理的用法。文件内容只经过当前面板。纯读取工具可删掉保存权限和操作。类型见 `index.d.ts`，限制和消息格式见 [面板文件传输](../docs/PLUGIN_API_1_3.md#面板文件传输)。

## 从面板复制和粘贴

执行 `node cli.cjs init note --clipboard` 和 `node cli.cjs pack note note.cbp`。导入后，在「剪贴便签 → 调用权限」仅授权「写入剪贴板」。输入一段测试文字，点击「复制文本」或「复制图片」。每次替换剪贴板内容前都需要确认。此时「粘贴文本」仍会被拒绝。需要读取时单独授权并确认，先确保系统剪贴板里只有测试文本。

读写各有对应的服务和权限，按需删除。示例的 `note/panel.html` 展示如何在可见面板的点击事件内调用 `connbase.clipboard`，处理取消、错误和迟到的粘贴结果。参见 `index.d.ts` 中的 `PanelClipboardRequest` 与 `PanelClipboardReply`。

## 订阅工作区事件

执行 `node cli.cjs init monitor --observe` 和 `node cli.cjs pack monitor monitor.cbp`，导入后在「工作区动态 → 调用权限」只授权「查询事件」。打开面板，点击「订阅查询事件」，切换到 SQL 编辑器执行 `SELECT 1`，返回查看语句与整批耗时。撤销授权后再执行一次，面板应停止接收该类事件。每类授权涵盖本工作区，面板只能看到状态摘要，收不到 SQL 原文和结果。

参见 `monitor/panel.html`。发送 `connbase.observe` 后用返回的订阅标识核对 `connbase.events`，逐批回复 `connbase.ack`，收到 `connbase.revoked` 时清除对应的订阅标识。类型见 `index.d.ts`。发布前删去用不到的服务和同名权限。

## 让面板跟随桌面主题

运行 `node cli.cjs init panel --panel`，打开生成的 `panel/panel.html`。宿主在隔离面板中注入公共样式，保存主题后直接更新根元素的 `data-cb-theme`，不会重载页面。面板只包含自身的 HTML、内联样式和脚本，无需打包 CSS 文件或请求外部资源。

| 用途 | 公共样式 |
| --- | --- |
| 页面与布局 | 在 body 上使用 `cbui-panel cbui-stack`，横向布局用 `cbui-row`，标题用 `cbui-title` |
| 表单 | `cbui-label` 关联输入框，`cbui-input` 支持 textarea，代码输入加 `cbui-code` |
| 操作 | `cbui-button` 配合 `data-variant` 选择 `primary`、`secondary`、`ghost` 或 `danger` |
| 提示 | `cbui-alert` 或 `cbui-badge` 配合 `data-tone` 选择 `success`、`warning`、`danger` 或 `neutral` |

面板专用布局可以用 `var(--cb-space-3)` 表示 12 px 间距，正文、次要文字、边框和背景分别用 `--cb-text`、`--cb-secondary`、`--cb-border` 和 `--cb-panel`。为错误提示设置 `role="alert"`，长任务进度用 `role="status"`。保留键盘焦点样式。

运行 `node cli.cjs pack panel panel.cbp` 后从桌面端导入。分别在浅色和深色下打开面板，输入文本并计算，再切换主题，检查输入和结果均保留。直接在浏览器打开 HTML 不会加载宿主样式或运行接口。更多说明见[面板协议](../docs/PLUGIN_API_1_3.md#自定义界面)。

## 离线测试协议

初始化 echo 模板。将 `{"phase":"encode","text":"hello"}` 保存为 encode.json，将 `{"phase":"decode","text":"24350d0a68656c6c6f0d0a"}` 保存为 decode.json。

```sh
node cli.cjs run echo encode.json
node cli.cjs run echo decode.json
```

第一条命令输出请求的十六进制和应答长度。第二条命令用样本模拟完整应答，应得到 hello。CLI 不建立网络连接。真实请求在桌面端连接并核对后发送。

## 分析 MySQL 日志

```sh
node cli.cjs init event-count --binlog
```

准备 events.json。SDK 试跑只读取这个文件，不连接数据库。

```json
{
  "text": "orders",
  "events": [
    {"position":4,"endPosition":120,"serverId":1,"eventType":"Write_rows","operation":"INSERT","database":"shop","table":"orders"}
  ]
}
```

```sh
node cli.cjs run event-count events.json
node cli.cjs pack event-count event-count.cbp
```

## 运行本机程序示例

先确认本机已安装 Go 1.21 或更新版本。在解压后的 SDK 目录用 PowerShell 生成示例并打开源码检查。在确认源码可信后执行构建命令。

```powershell
node cli.cjs init reverse --stdio
Get-Content reverse/main.go
node cli.cjs check reverse
node cli.cjs pack reverse reverse.cbp
go build -o reverse.exe reverse/main.go
```

打开扩展中心，导入 `reverse.cbp`。核对标识 `example.go-reverse`、版本 `1.1.0`、服务 `example.reverse` 和协议版本 1。点击「绑定程序」并选择自己编译的 `reverse.exe`。打开工具输入 `abc`，预期返回 `cba`。

构建包只含清单，不含可执行文件。改插件名、服务或版本时，同步修改 [main.go](../examples/sdk/stdio/main.go) 的握手结果，重新编译并绑定。查看[本机程序协议](../docs/PLUGIN_API_1_3.md#本机程序)了解进度确认、取消与退出方式。

## 安装和发布

在「扩展中心 → 导入本地插件」选择生成的 CBP，核对信息后确认安装。独立工具在「工具箱」中运行。带界面的插件可在扩展中心选择「在工作台打开面板」或「在独立窗口打开」。

在桌面端读取真实日志时，先安装提供 `mysql.binlog.read` 的 MySQL 连接器。从 [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins) 或 [Gitee](https://gitee.com/chaolemen/connbase-plugins) 下载官方插件，或在含子模块的客户端仓库根目录运行 `pnpm setup:plugins` 后导入 `examples/optional/mysql.cbp`。连接有日志读取权限的 MySQL 后，打开已安装的筛选器或分析工具，选择文件和起始位置。连接器读取一页，桌面端仅向分析脚本提供允许的事件字段。筛选器和分析工具都无需额外的日志插件。

在本地导入经过核对的包。CBP 包含可读的算法源码，请勿打入密钥或真实业务数据。

随包附带 [开发契约与运行接口](../docs/PLUGIN_API_1_3.md)、[清单 Schema](manifest.schema.json)、[TypeScript 声明](index.d.ts) 和各类型模板。编辑器可以单独关联 Schema，请勿在 manifest.json 内添加 $schema。类型声明只用于开发期。QuickJS 没有 require、外部依赖加载或原生系统接口。stdio 调用的程序具有本地用户权限，请自行审查并保管。

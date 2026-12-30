# ConnBase SDK 1.3 开发契约

桌面端和 SDK 只接受 `schemaVersion: "1.3"` 的清单。插件自身用 SemVer 独立编号。请按本文定义字段，用当前 SDK 校验和打包。

## 客户端与插件版本

- `schemaVersion` 固定为字符串 `"1.3"`。每次发布需递增插件自己的 `version`，只改构建标识不算升级。
- 必填的 `minAppVersion` 表示最低 ConnBase 客户端版本。两个版本号均使用完整 SemVer，最多 64 个字符。按 SemVer 比较预发布标识，忽略构建标识，例如 `2.0.0-beta.10` 高于 `2.0.0-beta.4`，低于 `2.0.0`。
- SDK 的 `check` 和 `pack` 可用于面向更高客户端版本的插件。试跑、安装、升级、启用及运行均须达到最低版本，否则先升级客户端。
- 升级时须保持插件类型、运行配置和权限不变。签名驱动还须保留驱动标识、类型、传输方式和已有能力。先断开正在使用的连接，再核对组合工具绑定的精确版本。更新后按需重新授权。

## 清单与权限

随 SDK 分发的 `MANIFEST.md` 和 `manifest.schema.json` 提供完整字段规范与示例。驱动标识、传输方式和工具目标以包内声明为准。只有协议连接器可在 `extension.runtime.deviceModels` 声明适配的设备型号。可省略，填写时为 1 至 8 个不重复的型号，每个匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$`。型号只用于展示与搜索，不改变网络权限或连接匹配规则。

清单包括 schemaVersion、minAppVersion、kind、id、version、name、description、可选 author、targets、permissions 和 extension。id 使用小写字母、数字、点和短横线，避开保留标识。extension 只含 runtime、布尔字段 ui、ai。connector 和 protocol 的 kind 为 connector，其他类型为 tool。binlog-filter 和 binlog 要求 targets 为 ["mysql"]。带连接角色的计算工具按声明顺序合并并去重目标驱动，其余填 []。permissions 按表中顺序列出所有适用项，没有权限时填 []。字段、顺序和入口文件受 SDK 校验。

签名驱动可用 `extension.runtime.profile.fields` 声明连接器表单。字段的类型、条件、可选值和示例见 SDK 的 `MANIFEST.md`。宿主在测试、保存与建连时校验参数，分别通过 `driverOptions` 和 `driverSecrets` 向签名驱动提供普通值和凭据。工具、事件及连接导出不包含这些字段。 `file` 字段通过系统对话框选择本机文件，路径按凭据管理。签名驱动从 `driverSecrets` 取得路径，自行验证文件内容。

`extension.runtime.profile.actions` 声明只由用户发起的连接器表单操作。驱动导出 `runFormAction(request, signal)`。宿主核对签名、当前连接、操作范围与输出，只将清单允许的普通字段交给用户预览。操作不会自动改写保存的连接。接口、超时和返回格式见 SDK 的 `MANIFEST.md` 中的「连接器表单操作」。

签名驱动可用 `connection.input` 能力在桌面测试或连接期间向用户请求一次性输入。每次请求都由宿主显示和核对，取消或超时会停止连接。使用方法见 SDK 的 `MANIFEST.md` 中的「连接时交互验证」。

```json
{
  "schemaVersion":"1.3",
  "minAppVersion":"2.0.0-beta.4",
  "kind":"tool",
  "id":"example.char-count",
  "version":"1.0.0",
  "name":"字符统计",
  "description":"计算输入文本的 Unicode 码点数。",
  "targets":[],
  "permissions":["ui:panel","ai:tool"],
  "extension":{"runtime":{"type":"quickjs","entry":"index.mjs"},"ui":true,"ai":true}
}
```

| 条件 | 权限 | 含义 |
| --- | --- | --- |
| binlog-filter | connector:read:mysql | 由宿主执行声明式筛选 |
| binlog | binlog:read:mysql | 读取所选 MySQL 事件页的指定字段 |
| quickjs、wasm 声明 runtime.bindings | connections:bind | 从桌面授权指定角色的连接摘要 |
| 包含 schema 角色 | schema:read | 取所选列名与基础结构 |
| 包含 routine 角色 | schema:read | 只取所选函数或存储过程的标识 |
| 包含 rows 角色 | data:read | 取所选列的结构和受限行值 |
| 包含 plan 角色 | plans:read | 按次确认预计执行计划 |
| protocol | network:connection | 用户创建和连接的单一 TCP 或 TLS 端点 |
| stdio | process:local | 手动选择且确认过的本机程序 |
| ui 为 true | ui:panel | 打开独立的自定义 HTML 面板 |
| ai 为 true | ai:tool | 有资格单独申请注册给 ConnBase AI |

connector、binlog-filter、binlog、protocol 的 ui 和 ai 都必须为 false。stdio 不得声明 ai。授权绑定插件标识、版本和脚本摘要，升级后重新授权。

CBP 是 ZIP 文件。根目录包含 `manifest.json`、声明的固定入口、可选的 `panel.html` 和 SDK 生成的 `checksums.json`。普通插件根目录各文件上限 64 KiB，完整包和解压后总量各限 256 KiB。已声明 `assets` 的面板可包含 `assets/` 下的文件，每个资源上限 1 MiB，该类包的完整包和解压后总量各限 4 MiB。签名连接器还必须有 `signature.ed25519`，其 `driver.cjs` 上限为 15 MiB，完整包和解压后总量上限均为 16 MiB。禁止使用任意文件路径或启动命令。

`check` 和 `pack` 校验清单、摘要及签名，不执行驱动。已签名 CBP 的 `check` 无需私钥。普通工具的 `run` 示例见 SDK 的 README.md。

## 第三方签名与发行目录

`publisher.ed25519` 由 44 字节 Ed25519 公钥 SPKI DER 和 64 字节签名拼接。签名内容是 UTF-8 前缀 `ConnBase/publisher/1\n` 后直接拼接 `checksums.json` 的原始字节，`\n` 表示单个 LF。摘要清单覆盖 `manifest.json` 及全部包内内容，不包含自身或签名文件。公钥指纹必须与清单一致。驱动包原有的 `signature.ed25519` 单独验签，两类签名不能混用。

`.cbtrust` 仅信任桌面内置发行公钥。前 64 字节是 Ed25519 签名，其余为 `JSON.stringify` 产生的 UTF-8 正文。签名输入为 `ConnBase/catalog/1\n` 和正文原始字节。总长不超过 4 MiB。`serial` 为递增正安全整数，`releases` 逐条绑定 `id`、`version`、`author`、`keyId`、`githubUrl`、`giteeUrl` 和整包 `sha256`。`revokedKeys` 存储指纹，`revokedVersions` 存储 `id` 与 `version`。三组记录合计最多 10000 条，追加时保留历史审核及撤销记录。

签名包安装、更新、启用和再次执行均受已导入目录约束。版本撤销只阻止对应版本，密钥撤销阻止该密钥的全部发行。安装文件和已有选择会保留。无法读取或核实本机目录时保留文件并报错。离线安装依赖用户获取最新目录，首次导入时无法判断是否还有更新的目录。

桌面端可[订阅固定的 HTTPS 文件](ConnBase-使用指南.md#自动更新发行目录)。订阅来源由主窗口确认，签名信任根只随客户端交付。手动导入与自动更新使用同一套校验和撤权逻辑。订阅地址、定时器与下载内容均不提供给插件。发布要求见 [SDK](../sdk/README.md#提供可订阅的目录)。

## 执行接口

| runtime.type | 固定声明 | 接口 |
| --- | --- | --- |
| connector | driver、defaultPort、profile | 独立 `driver.cjs` 导出 `createAdapter`，由桌面校验发布签名并按需加载 |
| binlog-filter | filter | 指定库、表、操作类型进行筛选，不带脚本 |
| binlog | entry 为 index.mjs | run({text,events})，读取当前 MySQL 会话的事件页 |
| quickjs | entry 为 index.mjs | run({text}) 返回 ScriptResult |
| wasm | entry 为 index.wasm | 跨语言纯计算，详见下文 |
| protocol | entry 为 index.mjs，另有 defaultPort 整数、tls 布尔值，可选 deviceModels 型号列表 | 只处理报文，请求和应答各调用一次 |
| stdio | `service` 为小写标识，`protocolVersion` 固定为 1 | 本机 JSON-RPC 2.0 任务，包内没有程序 |
| pipeline | steps 为有序的 2 至 8 个 {id,version} | 串联指定版本的计算插件，包内没有程序 |

### 签名连接器

`runtime.driver` 为 1 至 32 位小写字母、数字和下划线组成的驱动标识，以字母开头。`runtime.defaultPort` 采用十进制整数格式。`profile` 规定适配器类型、传输方式和可选能力。

| 字段 | 约束 |
| --- | --- |
| kind | `sql`、`mongodb`、`redis`、`elasticsearch`、`ssh` 或 `filesystem`，提供连接时须与适配器返回的 kind 一致 |
| transport | 文件型 SQL 使用 `file` 和端口 0。纯独立文件服务使用 `standalone` 和端口 0。SSH 使用 `ssh`，其余网络连接使用 `tcp`，端口为 1 至 65535 |
| accentColor | `#` 后跟 6 位十六进制颜色 |
| capabilities | 最多 16 个不重复的能力名，每个以小写字母开头，后续可用小写字母、数字、点和短横线，最长 64 字符 |
| defaults | 可选，允许 `username`、`database`，各为 1 至 64 字符的默认文本 |
| filesystems | 最多 8 个[虚拟文件服务](#虚拟文件服务)。`filesystem` 类型必填，其他类型可选。 |

连接器将协议实现、第三方库和所需资源构建成单文件 CommonJS 入口，只允许外部引用 Node.js 内建模块。提供连接时导出 `createAdapter(config,host,port,tunneled)`。仅提供独立文件服务时导出 `createFilesystem`。连接适配器实现 SDK `driver.d.ts` 中的适配器契约。SSH 隧道服务额外声明 `ssh.tunnel` 并导出 `createSshTunnel`。

需要复用 SSH 认证时，额外声明 `ssh.shared-tunnel` 和 `createSshHub`。主进程核对共享来源、指纹、环境和签名能力。连接器通过 `forward` 独立建立到每个目标的转发，关闭单条转发不得影响其他连接。[共享跳板机](共享跳板机.md)说明了用户授权和断线行为。隔离工具接收查询数据时，主进程提供[一次性数据快照](插件数据快照.md)，不开放连接句柄。

签名是对 `checksums.json` 原始字节生成的 64 字节 Ed25519 签名。桌面使用固定公钥校验并复核归档摘要。驱动在桌面主进程中执行，能使用当前连接凭据和本机文件、网络权限。签名只验证来源和完整性，驱动没有沙箱隔离。具体开发、签名和验证步骤见[独立插件开发](独立插件开发.md)。

### 虚拟文件服务

签名连接器在 [profile.filesystems](../sdk/MANIFEST.md#文件服务声明) 按标识和 `scope` 列出文件服务。缺少作用范围、范围与连接方式冲突、方法与签名能力不一致时拒绝使用。两种入口都返回 [FilesystemProvider](../sdk/adapter.ts)，须实现 `list` 和 `read`。连接器负责认证、远端状态和权限检查。普通工具和网页面板无法访问这些方法。

- **跟随连接**。使用 `scope: "connection"`。`createAdapter` 返回对象的 `filesystems` 按服务标识列出此类提供方。宿主在测试和建连时核对。每次操作带 `providerId` 和 `connectionId`，断开或重连后重新授权。
- **独立打开**。使用 `scope: "standalone"`。用户同意后，宿主为每个标签页调用一次同步工厂 `createFilesystem({providerId}, lifetime)`。仅传服务标识与本次授权的 `AbortSignal`。请求省略 `connectionId`，不会传入已保存的登录信息。可在首次列目录时异步初始化。工厂返回的实例须在 `lifetime` 中止时释放资源。参见[独立文件服务示例](../examples/sdk/file-library/driver.cjs)。

文件方法接收请求对象和该次调用的 `AbortSignal`，返回 Promise。只有在用户授权指定服务和标签页后才发出请求。方法超过 30 秒未完成时，宿主中止等待。锁定工作台、撤销、关页或停用对应插件会结束授权。服务应及时响应取消。已经生效的远端操作无法通过关闭窗口撤回。

| 方法 | 除身份外的输入 | 返回及限制 |
| --- | --- | --- |
| `list` | `uri`、`limit`、可选 `cursor` | `{entries,nextCursor?}`，上限 100 项。末页省略游标。游标最多 1024 字符，同一次翻页中不能重复。空页不发游标。 |
| `read` | `uri`、`maxBytes` | `{dataBase64,truncated,contentType?,etag?}`。返回的字节数不超过 `maxBytes`，未读完整时 `truncated` 为真。图片用实际 MIME 类型和原始字节。 |
| `download` | `uri`、`offset`、`maxBytes`、首块之后的 `etag` | `FileRange`，按版本分块读取。 |
| `upload` | `FileUpload`，含 `uri`、`transferId`、`phase` 和各阶段参数 | `FileUploadReply`，需要同时声明 `write` 和 `upload`。 |
| `write` | `uri`、`dataBase64`、`create`、`overwrite`、可选 `etag` | 新建时只设置 `create: true`，目标存在时失败。覆盖时只设置 `overwrite: true`，目标不存在或版本不一致时失败。 |
| `createDirectory` | `uri` | 需要 `mkdir`，仅创建当前目录的直接子目录。 |
| `rename` | `sourceUri`、`targetUri`、`overwrite` | 同目录改名。替换已列出的同名文件还需删除权限和明确的覆盖选择。 |
| `delete` | `uri`、`recursive` | 仅目录可选递归，未选择时必须拒绝删除非空目录。 |

条目包含 `name`、`uri`、`kind`，可选非负安全整数 `size`、带时区的 ISO 8601 时间 `modifiedAt` 和不带参数的 `contentType`。`kind` 为 `file`、`directory`、`symlink` 或 `other`，后两种只显示。每个名称为单段，最长 255 个 UTF-16 代码单元，不能用 `.`、`..`、正反斜杠、首尾空白、控制或方向控制字符。URI 为当前目录地址加 `encodeURIComponent(name)`，目录再追加斜杠，最长 4096 字符。同一目录的名称不得跨页重复。每次浏览最多保留 10,000 项，最多 500 次追加翻页。

预览的 `read` 和文本编辑的 `write` 采用带标准填充的 Base64，解码后最多 4 MiB。截断内容和无法识别的二进制内容不能通过文本编辑框保存。宿主只把最近一次完整读取的 `etag` 交给相应文件的覆盖请求，版本标记最多 1024 字符。未提供版本时先提示并发风险。驱动必须在远端原子核对版本，避免只在写入前另查一次。

`write`、`createDirectory`、`rename` 和 `delete` 都返回 `{success,message?,entry?}`。如果附带条目，须符合目标地址和目录规则。失败时不直接展示驱动错误和消息。只读连接禁止修改，其他连接逐次显示操作和目标并默认取消。拒绝或冲突时保留当前编辑内容。写入结果不确定时先刷新检查，宿主不会自动重试。示例见[文件柜驱动](../examples/sdk/filesystem/driver.cjs)。

#### 大文件分块传输

在签名清单中按服务声明 `download` 或 `upload`。保存位置和本机源文件由宿主在系统对话框中选择。连接器只收到远端 URI、身份、传输参数和数据，不接收本机路径。宿主串行调用，每次请求各有 30 秒时限。传输字节用 `Uint8Array`，偏移和总长度用非负安全整数，单位为字节。

下载从 `offset: 0` 开始，`maxBytes` 为 256 KiB。首次返回 `{offset,size,etag,bytes}`，后续请求携带首块的 `etag`。每块都须返回相同的完整文件长度和非空版本号，偏移必须与请求一致，字节数必须等于 `min(maxBytes, size - offset)`。空文件返回一个空块。版本不匹配时拒绝读取。宿主写入临时文件，完成后再次检查授权和目标再替换。

上传按服务实例、连接（若有）、目标和 `transferId` 隔离暂存内容。各阶段使用同一个标识。

| `phase` | 处理方式 | 成功响应 |
| --- | --- | --- |
| `begin` | 提供 `size`。新建用 `create: true, overwrite: false`。覆盖用 `create: false, overwrite: true` 并携带版本，取自确认前的 `read({…,maxBytes:1})`。 | `{nextOffset:0}` |
| `chunk` | 检查 `offset` 等于上次确认的位置，再追加 `bytes`。除末块外每块 256 KiB。空文件跳过此阶段。 | `{nextOffset}` 指向已收内容末尾 |
| `commit` | 检查长度，在一次原子操作内复核新建目标仍不存在或覆盖目标版本仍一致，再发布文件。 | `VirtualMutation` |
| `abort` | 幂等清理该次未发布的暂存数据，禁止删除已发布的文件。 | `{aborted:true}` |

提交前可取消。宿主在失败或中断时尝试清理，最多等待 3 秒。服务端必须自行回收过期暂存数据，以处理断网或进程退出。提交后若响应丢失，刷新并核对目标，避免重复提交。详见[类型声明](../sdk/adapter.ts)与[示例服务](../examples/sdk/filesystem/demo.cjs)。

### 脚本与输出

用户可以从 SQL 查询结果或表格页向已安装的 QuickJS、Wasm 或纯计算组合工具传递一次性的[脱敏数据快照](插件数据快照.md)。入口沿用 `text`，内容为用户确认的 JSON。插件没有额外查询、读取文件或访问连接的权限。

QuickJS 使用同步命名导出，例如 `export function run({text}) { return {type:"json",value:{count:[...text].length}} }`。每次运行创建隔离环境，不提供 Node.js、网络、文件或数据库接口。文本上限 64 KiB，含事件的输入上限 512 KiB，内存 16 MiB，脚本执行 2 秒，单次进程最多 5 秒。

binlog-filter 和 binlog 各自依赖已启用的 MySQL 连接器。签名清单须声明 `mysql.binlog.read`，当前适配器还须在 `capabilities` 中实际提供 `probe`、`list`、`read`、`scan`。桌面运行时需选择有权读取日志的活动会话，无需安装其他日志工具。

只有 `driver: "mysql"` 且 `profile.kind: "sql"` 的驱动可以声明 `mysql.binlog.read`。桌面端在用户选定并连接实例后运行 `probe(access)`。探测最多读取一条事件，成功返回文件列表，失败仅返回约定的错误码。预检不运行工具脚本，也不替代后续读取时的权限和会话校验。

binlog 从用户选定的连接与位置读取最多 500 条事件。只传 position、endPosition、serverId、eventType 和可选 operation、database、table。凭据仅供连接组件使用，桌面事件详情可能含原始 SQL。分析脚本不会接收 `Info`、原始 SQL、文件名、连接标识或凭据。取消后丢弃当前计算结果，正在进行的驱动读取可能仍需等待返回。

ScriptResult 序列化后上限 256 KiB。text 结果只有 type 和字符串 text。json 结果只有 type 和 value，最大嵌套深度 24。table 结果包含 type、columns 和 rows，最多 32 列、1000 行。列名为非空字符串，行长与列数一致。单元格限字符串、有限数字、布尔值或 null。HTML 只能通过声明过的面板提供。

### WebAssembly

模块仅导入 env.memory，宿主提供初始 32 页、上限 256 页的非共享内存。不得自带内存、表、启动段或系统调用。导出 run(ptr:i32,len:i32):i64。宿主将原始 UTF-8 文本写到偏移 1048576，长度不超过 65536 字节。返回值高 32 位为输出偏移，低 32 位为长度。结果须是有效 UTF-8，底座包装为 text。每次隔离运行，进程启动与执行总期限 5 秒。可使用能生成这一 ABI 的 C、Rust 或其他工具链。模板包含可读的 WAT 和生成的二进制。

### 协议连接器

导出 run({phase,text})。encode 阶段接收用户输入，返回 {type:"json",value:{hex:"...",untilHex:"0a"}}，或把 untilHex 换成 length 整数。hex 是原始请求字节的十六进制表示。请求最多 4096 字节，响应最多 32768 字节。响应结束符长 1 至 32 字节，不能与定长同时指定。decode 阶段的 text 为完整应答的十六进制串，返回标准 ScriptResult。脚本不获得主机地址、口令或 Socket 句柄。用户指定主机、端口并连接，TLS 由插件清单固定且必须通过系统证书检查。实际请求发送前由用户核对。单个连接一次处理一条请求。确认前取消不会发送报文。发送后取消、超时或帧异常会断开连接，已保存的端点保留。适用于逐次请求应答的协议，不支持主动推流或自动登录。

### 本机程序

绑定只接受用户亲自选择的可执行文件。**程序具有当前系统用户权限**，必须先审查来源及实现。插件包不能携带程序、路径、环境变量或参数。桌面端每次调用都核对程序摘要，使用独立临时目录，直接启动程序且不通过 shell。仅提供临时目录、语言和必要的系统目录变量。示例见 [Go 文本倒序](../examples/sdk/stdio/main.go)。

`runtime` 只含 `type: "stdio"`、`service`、`protocolVersion: 1`。协议版本、插件版本和清单版本分别校验。未声明协议或仍按单条 `run` 请求实现的程序不能使用。一个进程只服务一次用户授权的任务，任务结束即关闭。不共享会话，不接收宿主数据库连接或凭据。

双方使用 UTF-8 JSON-RPC 2.0，每条消息独占一行。标准输出只写协议消息。请求和响应使用相同的 `id`。宿主分配字符串标识，程序上报进度时使用从 1 开始的整数标识。下面各步只列出 `method`、`params` 和预期的 `result`。

| 方法 | 请求参数 | 正常结果 |
| --- | --- | --- |
| `initialize` | `{"protocolVersion":1}` | `{"protocolVersion":1,"id":"example.go-reverse","version":"1.1.0","service":"example.reverse","capabilities":["run","progress","cancel"]}`。标识、版本和服务须与安装包完全一致，能力列表按此顺序填写。这是协议校验，不能证明程序来源 |
| `connect` | `{}` | `{"connected":true}`。只在握手通过后发送 |
| `run` | `{"text":"abc"}` | `{"type":"text","text":"cba"}` 或其他合法 `ScriptResult`。只有进入此步才传入用户文本 |
| `disconnect` | `{}` | `{"connected":false}`。宿主收到后关闭标准输入，程序应正常退出 |

`connect` 和 `disconnect` 应支持重复调用。长任务用 `progress` 请求上报 `{"requestId":"本次 run 的 id","percent":25}`，百分比为 0 至 100 的严格递增整数。每次都需等宿主返回 `{"accepted":true}` 才能上报下一次。进度不允许携带文本、路径或业务数据。不要将请求内容写入错误或日志。

- 握手、连接、断开、等待退出各限 5 秒。运行期间超过 30 秒没有新进度或结果会超时，含准备和清理的任务总时限为 10 分钟。单行响应最多 257 KiB，结果序列化后最多 256 KiB。
- 运行中取消或超时时，宿主发送无 `id` 的 `cancel` 通知，参数为 `{"requestId":"本次 run 的 id"}`，随后关闭标准输入。程序应停止工作、释放资源并退出。400 毫秒后仍未结束，宿主将终止本次启动的进程。程序需自行清理衍生进程和打开的资源。
- 任一步失败可返回 JSON-RPC `error`。协议失败、响应错配、额外输出、异常退出或取消都将丢弃结果。宿主不回显程序的错误正文或标准错误输出。

### 自定义界面

宿主在插件内容前注入 ConnBase 公共样式，按已保存的桌面主题设置 `html[data-cb-theme="light"]` 或 `html[data-cb-theme="dark"]`。切换主题只更新根属性，不重载插件、不清空输入。主题更新由宿主处理，插件不需要申请权限或订阅消息。若图表确需重绘，可以用 MutationObserver 监听根元素上的 `data-cb-theme`。

在 body 上设置 `class="cbui-panel cbui-stack"`，布局、标题、输入框和主操作分别使用 `cbui-row`、`cbui-title`、`cbui-input` 和 `class="cbui-button" data-variant="primary"`。自定义布局可使用 `--cb-space-1` 至 `--cb-space-8` 的 4 px 间距刻度。颜色选用 `--cb-text`、`--cb-secondary`、`--cb-panel`、`--cb-border` 和 `--cb-danger` 等语义变量。样例由 `node cli.cjs init panel --panel` 生成。主题样式不计入 panel.html 的 64 KiB 上限，面板仍只允许一个 HTML 文件。

声明 `extension.ui: true` 和 `ui:panel` 时必须包含 `panel.html`。用户可在工作台标签或独立窗口打开同一个包。每个实例使用独立的内存会话和沙箱 iframe，可使用内联 CSS、JavaScript 和已声明的包内资源，不加载外部资源。面板没有桌面 IPC、凭据、当前连接或其他插件的接口。

面板用 `parent.postMessage({type:"connbase.run",id:"run-1",text:"输入"},"*")` 请求运行本插件。id 长度 1 至 80，使用英文字母、数字、短横线和下划线。响应为 `{type:"connbase.result",id,result}` 或 `{type:"connbase.result",id,error}`。面板应核对 `event.source === parent` 和 id，用 `textContent` 显示结果。同一实例一次只运行一个任务，stdio 面板每次调用仍需用户确认。

面板可用 `{type:"connbase.cancelRun",id:"run-1"}` 取消当前请求。宿主按面板实例和本次调用核对标识，丢弃取消后的进度与结果。仍在等待确认时取消，不会启动程序。运行中的本机程序上报进度时，面板会收到 `{type:"connbase.progress",id:"run-1",percent:25}`。进度达到 100 后仍需等待最终 `connbase.result`。

桌面切换标签或打开弹窗时，工作台面板保留已有输入和结果，隐藏期间拒绝新调用。按 Esc 把键盘焦点还给桌面，按 Ctrl+K 打开快速跳转。关闭标签或独立窗口、停用或替换插件、锁定工作区时，宿主销毁相应实例、取消任务并丢弃迟到的响应。

### 面板环境与资源

在 [行长分析示例](../examples/sdk/panel-resources/panel.html) 中，`connbase.ready` 先告诉可见面板当前的 `services` 和环境，面板再读取包内词典。后续用 `connbase.environment` 更新显示，保留输入和结果。两种消息均须检查 `event.source === parent`。切换标签可能再次收到就绪通知，避免重复初始化。

| 字段 | 含义 |
| --- | --- |
| `locale` | 扩展中心选择的插件语言。未选择时为 `zh-CN`。根元素 `lang` 同步更新。 |
| `theme`、`fontSize` | 当前 `light` 或 `dark` 主题与编辑器字号。读取公共样式变量和 `--cb-editor-font-size` 即可随设置变化。 |
| `fullscreen` | 当前包获准在该实例使用全屏。仍需用户在前台点击。 |
| `assetBase`、`assets` | 仅有资源的包提供。当前面板的资源根地址和路径列表，不能保存到下次打开或交给另一个面板使用。 |

**引用资源**　在[清单](../sdk/MANIFEST.md#插件语言与包内资源)逐个列出资源。使用 `./assets/chart.svg`、`./assets/chart.css` 和 `import('./assets/render.mjs')` 等相对地址。模块内部可以相对导入其他已声明的模块。Vite 构建使用 `base: "./"`。普通包内样式链接会生成带 `@import` 的 `style`，保留 `id`、`media` 和 `data-*` 标记，字体和图片相对于原样式表解析。用 `style.sheet.disabled` 切换。公开 CDN、开发服务器和磁盘路径均不可用。

**读取字节**　发送 `parent.postMessage({type:"connbase.readAsset",id:"labels",path:"assets/labels.json"},"*")`。路径须与清单完全相同，不能加 `./`。响应为 `{type:"connbase.assetResult",id,mime,bytes}` 或 `{type:"connbase.assetResult",id,error}`。`bytes` 为 `Uint8Array`，文本用 `new TextDecoder().decode(bytes)` 读取。按请求 ID 关联响应，每个实例最多同时 4 个请求，每秒最多 32 次。该操作只读取核验过的包内文件，无需本机文件权限。

**进入全屏**　在 `extension.runtime.services` 和 `permissions` 中列出 `panel:fullscreen`，等待授权。在用户点击事件内检查 `fullscreen` 与 `document.fullscreenEnabled`，再调用并等待 `document.documentElement.requestFullscreen()`。通过 `fullscreenchange` 更新按钮，退出调用 `document.exitFullscreen()`。用户按 Esc、隐藏面板或撤销授权会退出全屏。置顶浮窗不开放全屏。

### 面板发起 AI 会话

[批次耗时分析](../examples/sdk/panel-ai/panel.html)通过 `connbase.workspace` 提交草稿。清单在 `extension.runtime.services` 和 `permissions` 中列出 `ai:conversation`。仅限无连接绑定的 QuickJS 或 Wasm 面板。工作台推荐问题属于当前面板实例，主窗口展示推荐时只取当前工作台标签的列表。默认面板可动态提供，带有 `viewId` 的子面板还可使用[清单声明](../examples/sdk/panel-ai/manifest.json)的默认项。

| 操作 | 必填 | 可选 | 成功返回 |
| --- | --- | --- | --- |
| `openConversation` | `title`、`prompt`、`context` | `mode` 默认 `ask`，`send` 默认 `false` | `{opened:true}`，只代表已交给主窗口 |
| `setRecommendations` | `context` | `items` 会整体替换推荐，省略时使用清单默认项，空数组清除 | `null` |
| `clearRecommendations` | 无 | 无 | `null` |

每个请求附带独立的 `id`，响应为 `connbase.workspaceResult`。更新和清除推荐不要求用户手势。打开会话需面板可见且用户点击或按键。示例中两次调用各用一个请求编号。

```js
const context = { resource: { name: '导入任务' }, items: [{ status: '等待' }] }
parent.postMessage({
  type: 'connbase.workspace', id: 'suggest_1', op: 'setRecommendations', context,
  items: [{ id: 'wait', label: '检查 {{resource.name}}', prompt: '解释状态 {{items.0.status}}', order: 10 }]
}, '*')
document.querySelector('button').onclick = () => parent.postMessage({
  type: 'connbase.workspace', id: 'ask_2', op: 'openConversation',
  title: '导入任务', prompt: '现在还缺哪些排查信息？', context, mode: 'ask', send: true
}, '*')
```

- `title` 和推荐的 `label` 为 1 至 200 个字符，单行。问题 `prompt` 为 1 至 32000 个字符。长度按 UTF-16 代码单元计。不能只含空白。
- `context` 顶层必须为普通 JSON 对象。序列化后最多 2 MiB UTF-8，深度不超过 32，最多 10 万个节点。不接收日期对象、二进制对象、非有限数、循环引用或原型相关的键。只带必要且已脱敏的字段。快照会发给用户核对的模型。
- 推荐项使用同一套[清单规则](../sdk/MANIFEST.md#工作台推荐问题)。按 `order` 升序，同值保留原顺序，最多显示五项。双花括号中按点逐级取对象自身的键或从零起算的数组下标，只代入字符串、布尔值或数字。缺值、未解析或展开后超限的整项隐藏。禁止 `__proto__`、`constructor` 和 `prototype`。
- `ask` 使用固定快照、当前问题及本会话最近六轮完成的问答。工具列表为空。`agent` 需要 `extension.ai: true`、单独的 `ai:tool` 权限和用户授权，模型只能调用该插件已授权的本地计算入口。结构保护会阻止计算。推荐问题在该工具已获授权时使用 Agent，否则使用 Ask。两种模式都不继承数据库、终端、文件或其他插件的权限。快照中的连接标识仅是数据。
- 点击推荐或使用 `send: true` 时，如果已有可用模型，直接打开核对窗口。每次都由用户确认发送。插件收不到模型配置或回答。刷新资源不改写已有会话，列表不写入历史。关闭面板或撤权会停止请求，恢复授权须新开会话。主窗口至多同时保留 16 个有效面板快照。退出应用后清除会话。

### 预填已保存的连接

[连接调整助手](../examples/sdk/connection-draft/panel.html)声明 `connections:edit`，在面板里提供两个必须由用户点击或按键触发的操作。两次均发送 `connbase.workspace`，在 `connbase.workspaceResult` 中检查 `event.source === parent`、请求 ID 和 `error`。类型见 `EditField`、`EditChoice` 和 `EditCommand`。

1. 请求 `{type:"connbase.workspace",id:"select",op:"getEditFields"}`。用户在主窗口选择一条已保存且连接器可用的连接。取消返回 `value:null`。确认返回 `value:{ticket,fields}`，不含连接 ID、名称、原值、路径、凭据或是否已保存密码。字段描述包含键、类型、长度与清空规则，整数包含最小值和最大值。
2. 核对可编辑字段，在下一次点击时发送 `{type:"connbase.workspace",id:"review",op:"openEdit",ticket,fields:{name:"报表副本"}}`。省略 `fields` 可原样打开。成功只返回 `value:{opened:true}`。面板不会得知用户是否保存或最终值。若已有编辑器或选择窗口，先返回宿主处理。

| 字段 | 可用条件与格式 |
| --- | --- |
| `name`、`note`、`color` | 分别为非空名称（最多 128 个字符）、本机单行备注（最多 512 个字符）和 `#RRGGBB`。备注和颜色允许清空。 |
| `host`、`port` | 采用网络字段的连接。主机名或 IP 单独填写，最长 253 个字符。端口必须是 1 到 65535 的整数。 |
| `username`、`password` | 仅适用于对应认证模式。上限分别为 256、4096 个字符。指定密码表示替换，空字符串会清除密码。原密码只在宿主处理。 |
| `database` | SQL 和按字段连接的 MongoDB 可指定默认数据库，最多 256 个字符。 |

每次按返回的字段说明组装建议。文件型和使用 URI 的连接只允许修改名称、备注和颜色。不得提交连接器、文件路径、连接串、SSH 隧道、TLS、安全设置或自动执行选项。省略字段保留原值，清空须满足 `allowEmpty`。一个字段不合法会拒绝整份建议。目标或认证信息变化时仍需在主窗口重新填写或清除受影响的凭据。

选择窗口最多等待 2 分钟。`ticket` 只在原面板有效，5 分钟内可提交一次。重新选择、连接或驱动变更、关闭、撤权和工作区锁定后应重新开始。收到 `connbase.workspaceRevoked` 时清除建议。工作台只打开内存草稿。用户通过原有的连接表单测试、保存或取消，不会自动发起连接。

### 工作台联动与浮窗

[工作便笺示例](../examples/sdk/workspace/panel.html)使用无连接绑定的 QuickJS 面板。执行 `node cli.cjs init notes --workspace` 可生成完整源码。宿主把操作分成三个独立授权。每个都要同时列在 `runtime.services` 及 `permissions`，按需申请。

面板收到 `connbase.ready` 时，声明了任一工作台服务的包还会收到 `surface`。`kind` 为 `tab`、`window` 或 `floating`，`viewId` 为本包声明的工作台标识，默认面板为 `null`。`context` 只包含发起面板主动提供的文本，长度上限 4096 UTF-8 字节。重新显示时可能再次收到就绪消息，只在首次初始化时写入草稿。按普通文本处理，切勿拼接到 HTML 或脚本。

```js
const id = 'count-1'
window.addEventListener('message', ({source, data}) => {
  if (source !== parent || data?.type !== 'connbase.workspaceResult' || data.id !== id) return
  statusNode.textContent = data.error ?? (data.value.reused ? '已切回浮窗' : '已打开浮窗')
})
pinButton.onclick = () => parent.postMessage({
  type: 'connbase.workspace', id, op: 'openFloating',
  viewId: 'count', context: note.value, width: 440, height: 294
}, '*')
```

每次使用独立请求标识，格式同 `connbase.run`。成功回复的 `value` 默认为 `null`，失败返回 `error`。打开工作台或选择框只表示主进程转发了请求。关闭当前实例时不要等待回复。除读写标题和结束拖动外，操作需由可见面板内的键盘或指针交互触发。连续打开至少间隔 300 毫秒。只接受表中列出的参数。

| 权限 | 操作与参数 | 宿主行为 |
|---|---|---|
| `workspace:tabs` | `openPanel`，`viewId`、可选 `context` | 打开本包同一份 `panel.html` 的独立标签。传 `null` 回到默认面板，回到默认面板时不能附带文本。 |
| `workspace:tabs` | `openWorkbench`，`viewId` | 走桌面的脚本工作台入口。用户手动输入和执行，不自动调用脚本。 |
| `workspace:tabs` | `setTitle`，`title` 为短文本或 `null`。`getTitle`、`close` 无参数 | 标题最多 48 个 UTF-16 单元，禁止首尾空格、控制字符、格式字符和换行。保留工具名，传 `null` 恢复默认。读取返回完整标题。只能关闭当前面板。 |
| `workspace:files` | `openFiles`，无参数 | 主窗口列出已启用的独立服务及已连接的文件服务，由用户自行选择。新标签单独授权，面板永远收不到选项、授权、路径或文件数据。 |
| `workspace:floating` | `openFloating`，`viewId`、`width`、`height`、可选 `context` | 每个入口一个置顶窗口，`value.reused` 表示是否聚焦了原窗口。尺寸用逻辑像素，优先恢复已保存的位置和大小。 |
| `workspace:floating` | `closeFloating`，可选 `viewId` | 只关闭本包指定入口的浮窗。不指定时，在浮窗内只关闭自己，其他面板关闭本包所有浮窗。 |
| `workspace:floating` | `setSize`，`width` 和 `height`。`beginDrag` 无参数。`endDrag` 可带布尔值 `snap` | 仅当前浮窗可用。尺寸为 1 至 16384 的整数，宿主限制到 240 × 120 至 960 × 720 和可用工作区。拖动把手按下后捕获指针，移动后请求开始，松手请求结束。宿主跟随系统指针，失焦或指针停止移动时自动结束。默认吸附触及的边缘，传 `false` 可取消吸附。 |

`viewId` 必须出现在本包的 `runtime.views` 中且 `slot` 为 `workbench`。普通脚本标签、自定义面板和浮窗相互独立。同类型重复打开同一入口保留原输入，不会注入新的 `context`。主进程按已安装包和当前窗口检查来源。不得传入插件标识、连接标识、窗口句柄、路径或任意系统窗口参数。

浮窗保留宿主标题栏和关闭按钮。拖至没有任务栏和相邻显示器遮挡的边缘后，指针离开约 2.5 秒收起，悬停在 8 像素窄条上展开。主机只记录位置、尺寸和停靠边，按安装包与入口隔离。显示器移除后回到可见工作区。位置文件损坏时保留原件并拒绝打开。

存活的其他面板会收到 `{type:'connbase.workspaceRevoked',service}`。撤回标签权限关闭由面板打开的子面板并还原标题。撤回浮窗权限关闭本包浮窗。撤回文件服务入口权限关闭本包待选窗口，已打开文件页的授权由用户在对应页单独撤回。试用步骤见[打开子面板与浮窗](../sdk/README.md#打开子面板与浮窗)。

### 面板的本机存储

示例用 `node cli.cjs init settings --panel-state` 生成。QuickJS 或 Wasm 工具需要 `ui: true`、`runtime.services: ["storage:local"]` 和顺序一致的 `permissions: ["ui:panel", "storage:local"]`。如需 AI，将 `ai:tool` 加在末尾。禁止同时声明连接绑定。面板存储默认为关闭，用户在「调用权限」中确认后生效。

面板首次显示或重新可见时，宿主会向声明服务的面板发送 `{type:"connbase.ready",services}`。`services` 列出清单中的服务，实际授权以每次请求的检查结果为准。首次读取时要检查最近的用户输入，避免重复通知覆盖尚未保存的改动。依次发送请求，每次都等待对应的 `connbase.storageResult`。

```js
parent.postMessage({type:"connbase.storage", id:"load", op:"get", key:"indent"}, "*")
parent.postMessage({type:"connbase.storage", id:"save", op:"set", key:"indent", value:"4"}, "*")
parent.postMessage({type:"connbase.storage", id:"reset", op:"delete", key:"indent"}, "*")
```

以上为三条独立消息的格式示例。响应须核对 `event.source === parent`、类型和请求 id。成功时携带 `value`，读取返回字符串，未设置或写入、删除成功返回 `null`。失败时仅携带 `error` 说明原因。读取出错时要提示用户并保留原值。请求 id 与运行协议相同。键名匹配 `^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$`。单个值须为不含 NUL 的 UTF-8 字符串，最多 4 KiB。每包最多 32 项，全部键值对以 JSON 数组编码后最多 16 KiB。一个面板一次只允许一个存储请求，每秒最多 16 次。

宿主从当前包推导存储范围。工作台和独立窗口在获授权后共享同一包的已保存设置，输入和运行结果仍各自保留。未授权、隐藏、停用、锁定、换包时无法继续访问。撤销会关闭面板，保留已保存的设置。数据由本机系统安全存储加密。仅用于界面偏好，禁止保存凭据或业务数据。该服务不会开放任意文件访问、网络、跨包读取或外部调用。

### 在系统浏览器打开网页

无连接绑定的 QuickJS 或 Wasm 面板可申请最多 8 个浏览器来源。通过 `node cli.cjs init links --browser` 生成[项目主页示例](../examples/sdk/browser/panel.html)。下面的清单片段只申请打开 GitHub。

```json
{
  "permissions": ["ui:panel", "browser:https://github.com"],
  "extension": {
    "runtime": {"type": "quickjs", "entry": "index.mjs", "services": ["browser:https://github.com"]},
    "ui": true,
    "ai": false
  }
}
```

浏览器权限和 `network:` 分别声明、独立授权。同一域名换协议、子域名或端口都要重新声明。清单可声明规范的 HTTP 或 HTTPS 来源，小写主机名，省略默认端口。IPv4 使用完整点分十进制，IPv6 使用带方括号的规范写法，例如 `browser:https://[::1]:8443`。清单拒绝路径、尾斜杠、通配符、用户名、密码、查询和片段。Windows 轻量版仅允许通过系统浏览器打开 HTTPS 链接，在询问授权前拒绝 HTTP。

收到 `connbase.ready` 后确认 `services` 包含相应来源。用户在面板中点击或按键时发送请求。

```js
parent.postMessage({
  type: 'connbase.openUrl',
  id: 'docs-1',
  url: 'https://github.com/KungFuBytes/ConnBase'
}, '*')
```

- 请求地址可带路径、查询和片段。不得放入账号、凭据、连接参数或用户数据。拒绝空白、控制字符、反斜杠、无效百分号转义和其他协议。输入和序列化网址最多 4096 字符。[Windows 浏览器接口](https://www.electronjs.org/docs/latest/api/shell#shellopenexternalurl-options)限制为 2081 字符。超限会被拒绝。
- 每次只处理一个打开请求。桌面在独立的确认窗口显示插件名、标识、版本、来源和即将交给浏览器的完整网址。默认取消。网页可能使用浏览器中已有的登录状态，也可能继续跳转。插件不会获得页面、Cookie 或登录结果。
- 核对 `event.source === parent`、`type === "connbase.openUrlResult"` 和请求 id。成功时 `opened: true` 仅表示系统接受了打开请求。取消时 `opened: false`，失败时返回 `error`。隐藏、关窗、锁定、换包或撤权会取消待确认操作。撤权另发 `{type:"connbase.browserRevoked",service:"browser:https://github.com"}`。已交给系统的网页由用户自行关闭。
- 面板可监听本地表单的 `submit` 事件，请先调用 `event.preventDefault()`。直接提交到网站、弹窗和外部导航仍被禁止。

### 面板受限联网

用 `node cli.cjs init repo --network` 生成[公开仓库概览](../examples/sdk/network/panel.html)。在无连接绑定的 QuickJS 或 Wasm 面板中，为每个站点分别声明来源。

```json
{
  "permissions": ["ui:panel", "network:https://api.github.com"],
  "extension": {
    "runtime": {"type": "quickjs", "entry": "index.mjs", "services": ["network:https://api.github.com"]},
    "ui": true,
    "ai": false
  }
}
```

- 最多 64 个不重复的 HTTPS 来源。用小写 ASCII 公网域名，至少两段，顶级域名只含字母，省略默认端口 443。非默认端口须显式声明。拒绝通配符、IP、国际化域名编码、本地保留后缀、用户名、密码、路径、尾斜杠、查询参数和片段。CLI、桌面及商城核对权限值和顺序。
- 在面板获得焦点时通过点击或键盘触发。用户先在「调用权限」授权该来源，再逐次核对方法、完整网址和待发送的文本。选取消不会开始域名解析。禁止在网址或正文中放入账号、密钥、用户数据或本地路径。原生请求不使用用户浏览器的 Cookie、登录凭据或插件指定的请求头。面板自身的直接联网仍被禁止。
- 发送 `parent.postMessage({type:"connbase.network",id:"repo-1",method:"GET",url:"https://api.github.com/repos/KungFuBytes/ConnBase"},"*")`。网址是最多 1024 个可打印 ASCII 字符的规范 HTTPS URL，允许路径和查询，拒绝凭据、片段、反斜杠、空格和需要规范化的路径。GET 与 HEAD 不传正文。POST 必须带 `body` 字符串，使用 UTF-8 纯文本，最多 2048 字节。一个实例同时只处理一次请求。
- 只连接经核验的公网解析结果。任一结果落入受限地址段则拒绝，连接时固定已核验的 IP，使用原域名验证 TLS 证书。拒绝重定向、压缩响应和未返回 `Access-Control-Allow-Origin: *` 的站点。确认后最多等待 15 秒，响应正文最多 1 MiB。
- 收到 `connbase.networkResult` 时核对 `event.source === parent` 和请求 id。成功时 `value` 含 `status`、`contentType` 和 `bytes`（Uint8Array）。自行检查状态码、解码并验证结构，用 `textContent` 显示。原生确认取消时 `value` 为 null，失败时仅有 `error` 说明原因。
- 用 `parent.postMessage({type:"connbase.networkCancel",id:"repo-1"},"*")` 取消对应操作。隐藏、关闭、锁定和撤权都会中断进行中的请求。撤权另发 `{type:"connbase.networkRevoked",service:"network:https://api.github.com"}`。丢弃旧结果，更新授权提示。中断不能收回已经发出的数据。

### 面板文件传输

用 `node cli.cjs init transfer --files` 生成[文件分块复制](../examples/sdk/files/panel.html)。无连接绑定的 QuickJS 或 Wasm 面板可在 `runtime.services` 中声明 `files:read`、`files:write` 中的一项或两项，在 `permissions` 的 `ui:panel` 后依次列出。用户在「调用权限」分别授权。读取时由用户选择文件或确认拖入项目，保存时由用户选择目标。插件只能提交建议文件名，不能指定本机路径。

请求使用 `parent.postMessage({type:"connbase.files",id,op,...参数},"*")`。请求 id 遵循面板协议，同一时间不能重复。收到消息后先核对 `event.source === parent`、`type === "connbase.filesResult"` 和 id。成功取 `value`，失败取 `error` 并停止后续处理。文件数据使用 `Uint8Array`，不做字符串转换。下一块的起点按字节计算。

| 操作 | 参数 | 成功时的 value |
| --- | --- | --- |
| `pick` | `multiple` 布尔值 | `{files}`。每项有 `handle`、`name`、`size`、`contentType`。取消返回 `null`。 |
| `read` | `handle`、`offset` 和可选的 `length` | `{bytes,eof}`。单次 1 至 262144 字节，默认 262144。到达末尾可返回空块。 |
| `beginSave` | `name` 和可选的 `size`、`contentType` | `{handle,chunkBytes}`。取消返回 `null`。大小已知时传入准确字节数，未声明时最多写入 64 MiB。 |
| `write` | `handle`、`offset` 和非空 `bytes` | `{written,nextOffset}`。从 0 开始顺序写，每次不超过 `chunkBytes`。每块等候确认。 |
| `finish` | 写入标识 `handle` | 返回 `null`。核对长度、刷盘、复查目标和权限后替换目标文件并结束写入。 |
| `cancel` | 任一有效 `handle` | 返回 `null`。释放读取标识或丢弃临时写入，不会删除源文件。 |

`pick` 与 `beginSave` 由获得焦点的可见面板在点击或键盘操作中触发，必须等当前选择完成。保存建议名为 1 至 180 个字符的普通文件名，不能含路径、控制字符、设备名、首尾空白或首尾点号。新目标由系统保存框决定。用户仍需核对位置和扩展名。

在声明读取服务的面板中，`connbase.drag` 提供 `active` 和拖动时的位置 `position`。用户确认后，`connbase.dropped` 返回 `position` 与 `value:{dropId,files,truncated}`。坐标 `{x,y}` 相对于面板的左上角。拖入文件另有 `relativePath`，用 `/` 分隔并含顶层文件夹名。取消时 `value` 为 `null`，失败时返回 `error`。最多展开 8 层、2000 个文件，遍历上限 16000 个项目。跳过点开头的项目与符号链接。若 `truncated` 为真，应提示选择不完整并允许用户重新选择。清单使用临时标识保存在内存，实际读取时再打开文件。

每个面板最多保留 4096 个标识，同时最多 4 个保存目标、4 个在途操作。写入连续 5 分钟无操作会自动取消。操作失败或用户取消时，应在 `finally` 中释放不再使用的标识。切走面板后不能继续读写。收到 `connbase.filesRevoked` 后按 `service` 清除对应标识。关闭、锁定工作区、停用、换包会释放整个面板的文件。另一个面板、重新授权或重开均不能复用旧标识。参见 [PanelFileCommand 与返回类型](../sdk/index.d.ts)。

### 系统剪贴板

在无连接绑定的 QuickJS 或 Wasm 面板中按需申请 `clipboard:read` 与 `clipboard:write`。只复制结果时，设置 `runtime.services: ["clipboard:write"]`、`ui: true` 和 `permissions: ["ui:panel","clipboard:write"]` 即可。用户在「调用权限」分别授权读写。每次访问前，宿主还会显示原生确认框，默认取消。

在获得焦点的可见面板内，由点击或键盘操作发送请求。每次传一个对象，使用与运行协议相同格式的唯一请求 id。以下操作相互独立。

```js
parent.postMessage({type:'connbase.clipboard', id:'paste-1', op:'readText'}, '*')
parent.postMessage({type:'connbase.clipboard', id:'copy-1', op:'writeText', text:'测试内容'}, '*')
// png 是编码后的 PNG 文件字节，类型为 Uint8Array。
parent.postMessage({type:'connbase.clipboard', id:'copy-2', op:'writePng', png}, '*')
```

检查 `event.source === parent`、`type === "connbase.clipboardResult"` 和等待中的 id。成功时 `value` 为读到的纯文本或写入成功后的 `null`。拒绝、取消、超限和系统错误只返回 `error`。等待答复期间若输入已变化，保留用户刚修改的内容。完整处理见[剪贴便签](../examples/sdk/clipboard/panel.html)。

文本按 UTF-8 计，非空、不含 NUL，最多 256 KiB。图片仅支持写入 PNG，最多 2 MiB，单边不超过 4096 像素，像素总数不超过 4194304。宿主先检查文件头和尺寸，在确认后解码并复核尺寸。遇到无效图片直接拒绝。禁止后台发起访问。请求处理期间拒绝并发操作，面板隐藏、关闭、插件变化或权限失效时中止未完成的访问。

### 订阅工作区事件

使用 `node cli.cjs init monitor --observe` 生成[工作区动态](../examples/sdk/observe/panel.html)。仅限无连接绑定的 QuickJS 和 Wasm 面板。只观察查询时，在 `extension.runtime` 设置 `services: ["events:queries"]`，并声明 `ui: true` 和 `permissions: ["ui:panel","events:queries"]`。申请多项服务时，按[清单顺序](../sdk/MANIFEST.md)逐一列出。每一类默认关闭，用户在「调用权限」单独授权，范围为整个工作区。

| 服务 | 可见信息 |
| --- | --- |
| `events:connections` | 正式连接、失败、隧道中断和断开。用随机会话标识关联同一次连接，连接失败无标识，重连生成新标识。 |
| `events:queries` | 编辑器、手动事务、临时写入及预计执行计划的任务状态。查询按整批和逐语句返回耗时与成功、失败或取消状态。语句序号从 0 开始，消息只报告序号。 |
| `events:transfers` | 导入导出任务的预览、写入、提交或导出进度，包含已处理行数，可选总行数与表序号。写入临时文件后仍可能取消或失败。 |
| `events:ai` | 模型任务开始、工具调用、等待审批、工具结束、任务完成或失败。此权限不会开放 AI 调用工具的入口。 |
| `events:plugins` | 安装、启用、停用、移除和面板启动、启动失败或关闭。 |

每个事件包含 `id`、`tsMs`、`kind` 和 `payload`。查询、传输和模型任务另有随机 `task`。字段见 [PanelObservation](../sdk/index.d.ts)。宿主只发送表中的状态，不附带 SQL、参数、结果、错误正文、连接配置、插件标识、文件路径、模型输入输出和工具参数。

```js
let token
window.addEventListener('message', ({ source, data }) => {
  if (source !== parent) return
  if (data?.type === 'connbase.observed' && data.id === 'watch-1') {
    if (data.error) return console.warn(data.error)
    token = data.subscription
  }
  if (!token || data?.service !== 'events:queries' || data.subscription !== token) return
  if (data.type === 'connbase.revoked') token = null
  if (data.type !== 'connbase.events') return
  try {
    if (data.skipped) console.warn('遗漏条数', data.skipped)
    for (const event of data.events) console.log(event.kind, event.payload)
  } finally {
    parent.postMessage({type:'connbase.ack', subscription:token, batch:data.batch}, '*')
  }
})
// 在可见面板中由用户触发。
parent.postMessage({type:'connbase.observe', id:'watch-1', service:'events:queries', enabled:true}, '*')
```

请求 id 格式与运行协议相同。每个实例每秒最多 32 次订阅操作。同类重复订阅返回原标识。使用新的请求 id 和 `enabled:false` 停止订阅，收到 `connbase.observed` 后按对应 id 清除标识，成功时 `subscription` 为 `null`。撤销授权会收到 `connbase.revoked`，同一面板的其他类别继续生效。

切换标签后已有订阅继续接收事件。每个面板每类同时最多有一个未确认批次，每批最多 32 条。确认前最多缓存最近 128 条，溢出时丢弃最早的记录，在下一批的 `skipped` 报告遗漏数。过期确认无效。面板关闭、插件停用或替换、工作区锁定时清理订阅和队列。重新订阅不会重放历史或补发旧任务的完成通知。

### 工作台与结果视图

QuickJS 和 Wasm 可在 `extension.runtime.views` 数组中按顺序注册 1 至 8 个入口。每项声明包内唯一的 `id`、类型 `slot`（`workbench`、`result` 或 `task`）和同类中唯一的显示名 `label`。带连接角色的工具只可注册工作台。注册本身不分配查询、面板、文件或网络权限。详见[清单约束](../sdk/MANIFEST.md#工作台标签和结果视图)和[可运行示例](../examples/sdk/workbench/manifest.json)。

运行时通过 `view.id` 和 `view.slot` 区分入口。QuickJS 读取 `{text, view}`，Wasm 读取同一对象的 UTF-8 JSON 字节。没有视图时，QuickJS 不含 `view`，Wasm 只接收文本字节。工作台的标签实例、连接凭据和会话标识留在客户端。结果视图逐次确认[单次行快照](插件数据快照.md#在原表中查看插件结果)，不传 SQL、连接配置或页面句柄。页面使用现有输出类型，HTML 按文本显示。

[任务结果视图](插件数据快照.md#查看任务结果)额外声明 `source`（来源工具标识）和 `output`（`text`、`json` 或 `table`）。主进程按成功运行时的工具版本和当前授权核对来源，确认后交付 `TaskViewInput` 的 JSON 文本。该视图不继承来源的连接权限。来源输出不会自动送到 AI、MCP、CLI 或其他视图。

### 工具连接角色

工具使用 `runtime.bindings` 声明 1 至 4 个角色，字段为 `role`、`label`、`targets`、`capabilities` 和 `access`。同角色可在多种驱动中任选一种。工具箱普通运行需授权全部角色。未连接时先在工作台建连。带角色的工具禁止启用面板或作为组合步骤。其他入口需要显式声明[连接动作](../sdk/MANIFEST.md#连接动作)并逐项授权。

底座只交付按角色授权的文本数据。可在本机 SDK 运行 `node cli.cjs init field-check --bound-tool` 查看示例。授权绑定到当前窗口、插件版本及包摘要、角色和在线会话。每次运行重新核对驱动和读取范围。连接断开、工作台锁定、换包、停用、手动撤销会使相应授权失效。

### 函数和存储过程

用 [例程核对示例](../examples/sdk/routine-info/manifest.json) 声明 `access: "routine"`。连接器需提供 `sql.catalog-search` 和 `sql.routines`，工具声明 `["connections:bind","schema:read"]`。在角色输入的 `routine` 字段读取库名、名称和类型，以及该驱动返回的命名空间、包名和参数类型签名。宿主保留连接标识，在授权前和每次运行前核对全部字段。无法核实或有歧义时停止，不调用该函数或过程。按名称和签名核验无法识别同标识下的函数体变更。

示例输入中的一个角色如下。

```json
{"role":"routine","driver":"postgresql","readOnly":true,"capabilities":["sql.catalog-search","sql.routines"],"routine":{"database":"shop","schema":"sales","name":"tax","type":"function","signature":"(integer)"}}
```

### 预计执行计划

在计算工具的 `runtime.bindings` 中声明 `access: "plan"`，选择 MySQL、PostgreSQL、SQLite 中一个或多个目标并要求 `sql.catalog-search`。权限按角色要求合并，`plans:read` 放在所有读取权限之后，若有 `ai:tool` 则继续追加。结构保护开启时拒绝。此角色从工具箱或连接入口发起，不能借用表的字段授权。

1. 用户选择已连接的会话和默认库。宿主核对连接器、驱动来源、能力和实际库名，并请求连接授权。默认库只决定语句在哪个库下解析，应核对 SQL 中所有限定名。插件没有打开连接的接口。
2. 对每个计划角色，客户端在隔离环境中调用一次入口。`JSON.parse(text)` 的 `kind` 为 `planRequest`，包含 `role`、`driver`、用户输入 `text` 和 `limits`，无连接标识、库名字段、凭据、其他角色的数据。插件返回 `{type:"json",value:{mode:"estimated",sql:"SELECT id FROM orders",timeoutMs:10000}}`。超时为可选正整数，按 15000 毫秒封顶。查询最长 8192 个 UTF-8 字节。
3. 宿主验证单条 SELECT 或只读 WITH，拒绝直接 EXPLAIN、实际执行、写操作、多语句、注释、会话变量及无法确认只读的函数。按驱动生成估算语句。用户逐次确认后重新检查权限和目录。取消、超时、连接更换或撤权时丢弃结果。驱动支持取消时会收到中止信号，无法物理中止的同步操作仍可能需要等驱动返回。
4. 最终输入沿用 `kind: "connections"`。计划角色的 `plan` 含 `mode: "estimated"`、`format`、`rawPlan`、`truncated`、`warnings`。PostgreSQL 返回 `text`，MySQL 与 SQLite 返回 `table`，其 `rawPlan` 为 `{columns,rows}`。不交付源查询结果集、驱动消息或错误详情。

每份计划最多 128 行、16 KiB，按完整行保留，超限时标记 `plan_rows_truncated` 或 `plan_truncated`。首行已超限或格式不符时拒绝交付。全部角色内容与用户输入合计仍限 64 KiB。预计计划可能包含索引、对象名和过滤常量，请避免在输入中粘贴凭据。部分函数在数据库优化阶段也可能触发操作，请优先使用权限受限的只读账户。参见 [MySQL 派生表与估算的注意事项](https://dev.mysql.com/doc/refman/8.4/en/derived-tables.html) 和 [PostgreSQL EXPLAIN](https://www.postgresql.org/docs/current/sql-explain.html)。

### 底座调用权限

底座负责发现、鉴权、运行和审计。插件在清单内声明计算动作，直接使用宿主提供的调用入口。独立工具在「扩展中心 → 已安装 → 调用权限」分别授权。连接工具在「工具箱 → 连接动作授权」逐个确认。底座调用时会复核授权、插件版本和组合依赖。撤销授权后，已缓存的工具名也不能继续用于该入口。

| 运行类型 | ConnBase AI | MCP 与 CLI | 调用参数 |
| --- | --- | --- | --- |
| `quickjs`、`wasm` 独立文本工具及 `pipeline` | 需声明 `extension.ai: true` 和 `ai:tool` 并获授权 | 可分别授权，与 `extension.ai` 无关 | 仅 `text`，UTF-8 最多 64 KiB |
| `quickjs`、`wasm` 独立工具声明 `runtime.actions` | 动作含 `ai`、`extension.ai: true` 和 `ai:tool`，按动作授权 | 仅限动作声明的入口，分别授权 | `inputSchema` 规定的 JSON 对象，最多 64 KiB |
| `quickjs`、`wasm` 同时声明 `bindings` 和 `actions` | 需声明并授权 AI，全部角色须在当前会话的已选连接范围内 | 每个目标均须符合桥接白名单和生产环境策略 | 参数与所需角色的授权数据合计最多 64 KiB |
| `binlog` 分析脚本 | 不提供 | 可分别授权 | 必填 `connectionId`、`file`、`position`、`limit`，可选 `text` |
| `binlog-filter`、`connector`、`protocol`、`stdio` | 不提供 | 不提供插件调用入口 | — |

无连接绑定的工具可声明 1 至 16 个[计算动作](../sdk/MANIFEST.md#计算动作)。每个动作提供独立的名称、说明和参数定义。只给某个动作授权，不能通过同一入口直接调用其他动作或通用文本入口。宿主按当前包及动作校验权限，向运行时传入 `{text: "", action, arguments}`，不提供连接信息。参考[样本指标](../examples/sdk/actions/index.mjs)。

[连接数值统计](../examples/sdk/bound-actions/manifest.json)按动作声明 `roles`。连接授权、动作授权分开确认。宿主给每组「插件、动作、入口、有序角色授权」分配临时目标。同一角色可以分别授权不同连接。输入由宿主组装为 `BoundActionInput`，工具从 `text` 解析。每个角色只收到用户核对的数据。涉及预计执行计划时，提议阶段的文本为 `{action, arguments}` 序列化后的 JSON，取得计划仍须用户逐次确认。

结构保护、无目标 AI 会话、面板会话均不会暴露连接动作。用户撤销角色、断开、重连、切换结构保护、锁定工作台或更换包后，该组授权失效，执行中的迟到结果会被丢弃。撤销单个调用入口时，同一角色的其他入口继续有效。

内置 AI 无需桥接，下一轮请求重新获取工具。传回模型的结果上限为 32 KiB。客户端应将插件说明和输出视为不受信任的数据。 面板发起的 Agent 会话只允许当前插件已获 AI 授权的动作。可用动作改变后需重新打开会话。

通过 MCP 与 CLI 调用桌面插件需经运行中的本机桥接。[每个 MCP 客户端](MCP客户端.md)使用独立的本机令牌，CLI 专用令牌只用于 CLI。另有[独立只读模式](独立只读工作台.md)，使用单独配置的签名连接器和表字段授权，不会加载桌面插件授权或调用脚本。

- MCP 每次 `tools/list` 重新列出可用工具，不推送列表变更。直接列出插件工具时，`tools/call` 的 `params.name` 使用列表中实际的 `cb_` 开头的名称，`params.arguments` 遵循对应 `inputSchema`。成功时 `result.content[0].text` 为 `ScriptResult` 序列化后的 JSON。
- 桌面构建后，在仓库根目录运行 `node dist-electron/cli.cjs plugin list --json` 返回包含 `id`、`name`、`version`、`description`、`kind`、`inputSchema` 的对象数组。`node dist-electron/cli.cjs plugin run <id> --stdin --json` 从标准输入读取文本，输出 `ScriptResult`。也可用 `--text <文本>` 代替 `--stdin`。
- 声明动作的插件按获准动作返回多项，`kind` 为 `action`，独立动作由 `id` 和 `action` 共同定位。执行 `plugin run <id> --action <action> --stdin --json` 时只传参数对象，可用 `--args <JSON>` 代替 `--stdin`。不能混入文本或连接选项。MCP HTTP 和 stdio 均以直接列出或按需获取的工具名为准。
- 连接动作还会返回临时 `target`。即使只有一个目标，CLI 也必须显式传 `--target <target>`。MCP 将目标固定在工具名中。客户端只能提交动作参数，不能通过参数覆盖连接、角色或范围。过期后需重新授权并查询列表。
- Binlog 的 `connectionId` 可为已连接的 MySQL 连接 ID 或名称。`file` 为日志文件名，`position` 为 4 到 4294967295 的整数，`limit` 为 1 到 500 的整数。CLI 对应 `--connection`、`--file`、`--position`、`--limit`。连接须符合白名单和 PROD 策略，Schema-Only 结构保护须关闭。底座读取事件后只将元数据和可选文本交给脚本，外部仅返回分析结果。

### 插件工具发现

每个客户端有单独的连接和工具列表，空列表不授权。连接列表可选具体标识或单独的 `*`。工具列表可选完整工具名、`builtin:*`、`plugin:*` 或 `plugin:<id>:*`。通配会包含未来满足条件的工具。宿主先核对桌面授权、全局范围、客户端和连接状态，再决定使用哪种发现方式。内置工具按授权直接列出。

- `flat` 直接列出可见插件工具，按其当前名称调用。`lazy` 有插件可见时提供下表的三个工具。`both` 同时提供两者。`auto` 按当前可见插件工具数量选择，40 项以内用 `flat`，超过时用 `lazy`。
- 表中名称是 `tools/call` 的 `params.name`。所有参数放在 `params.arguments` 中，结果在 `result.content[0].text` 中，按 JSON 解析。

| 名称 | 参数 | 返回 |
| --- | --- | --- |
| `connbase_plugin_list` | 空对象或可选字符串 `query` | 数组，每项包含 `pluginId`、`version` 和工具数 `tools` |
| `connbase_plugin_tools` | `pluginId` | 可见工具的 `name`、`description` 和 `inputSchema`。无权限时返回空数组 |
| `connbase_plugin_call` | `pluginId`、上一步返回的完整名称 `tool` 和工具参数对象 `arguments` | 与直接调用相同的结果 |

两种入口共用调用授权、取消和审计。按需加载时直接调用未列出的工具、跨插件组合名称或猜测无权使用的名称会返回 `-32601`。查询和调用之间权限可能变化，请重新发现工具。

### 取消 MCP 工具调用

桌面桥接使用 [MCP 取消通知](https://modelcontextprotocol.io/specification/2024-11-05/basic/utilities/cancellation)。取消只针对当前会话里仍在运行的 `tools/call`，不会撤销插件授权或关闭数据库连接。请求编号用安全整数或 1 至 256 个字符的字符串。数字 `0` 与字符串 `"0"` 不同。请勿在同一会话复用请求编号。

- **stdio** 通过同一进程写入一行 `{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":42}}`。其中 `42` 对应之前发出的工具调用编号。通知本身没有 `id`。桥接立即中止活跃请求，跳过尚未执行的已取消请求，后续请求仍可运行。
- **HTTP** 客户端向 `/mcp` 发送 `initialize`，保存响应头 `Mcp-Session-Id`。后续工具调用和取消通知都须带同一会话头及该客户端的令牌。取消通知返回 HTTP 202，已取消的原调用以 HTTP 204 结束，均无 JSON 响应。直接发出的无会话请求只能通过关闭对应 HTTP 请求取消。没有会话头的通知不会中断其他客户端的调用。
- **结束会话** 发出带原会话头的 `DELETE /mcp`，该会话的在途调用一并取消。空闲 30 分钟、重启桥接或更新全局桥接配置后原会话失效。遇到 HTTP 404 请重新初始化并重新发现工具。最多保留 128 个会话和 128 个在途工具调用。会话头用于区分请求，鉴权使用该客户端的独立令牌。修改单个客户端权限、重置其令牌或撤销该客户端后，仅它的会话失效，在途调用也会取消。参见 [HTTP 会话管理](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports#session-management)。

插件任务和只读 SQL 会收到取消信号。底座丢弃迟到结果，审计不保存取消原因。数据库是否立即停止执行取决于连接器。取消无法收回已经交付的结果。上述行为适用于桌面桥接，独立只读模式使用单独入口。

### 组合

组合仅允许已启用、精确版本的独立 QuickJS 和 WebAssembly 工具。不得重复、引用自身、嵌套组合或隐式取得网络、数据库和本机程序权限。前一步的 text 原文、json 的 value 序列化文本或 table 的完整 JSON 作为下一步 text，最后一步保留原类型。缺失依赖时标记不可用。任一步失败、取消或版本切换时丢弃结果。

## 安装和分发

桌面打包版会在新配置中预装随附插件，源码开发模式不预装。用户从本地导入 CBP 或声明式筛选 JSON。桌面按安装记录加载连接器并管理会话。连接器缺失时，可恢复原插件，或在编辑连接时改用同驱动的连接器。

官方插件免费开源，由独立的 [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins) 和 [Gitee](https://gitee.com/chaolemen/connbase-plugins) 仓库按插件版本发布。开源桌面版本地导入无需仓库地址。使用商城版发布时，在上传界面至少提供一个公开的 GitHub 或 Gitee 仓库首页，建议两个都填。地址对应发布记录，请勿将 `githubUrl` 或 `giteeUrl` 添加到清单。详见[公开源码与分发](独立插件开发.md#公开源码与分发)。

1. 桌面在安装前校验文件、摘要和权限，确认后使用预览时的快照。安装签名驱动前，请确认信任签名者。
2. 升级需保持标识、类型和执行配置，插件版本号必须更高。更换运行方式、协议、组合依赖或权限时请使用新 ID。更新连接器前先断开连接。
3. 禁用、卸载或更换插件包会使相关运行失效。更新后请重新核对调用权限和本机程序绑定。

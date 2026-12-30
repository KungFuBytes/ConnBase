# ConnBase 插件清单规范 · 1.3

每个插件在包根目录放一个 UTF-8 编码的 `manifest.json`。**开发时声明适用范围，打包时校验，安装前展示，连接后再检测实际能力。** 驱动标识、工具权限和设备型号用途不同，不能互换。

- [JSON Schema](manifest.schema.json) 用于编辑器补全和结构检查。请在编辑器中关联 Schema，清单不接受 `$schema`、`tags` 等额外字段。
- [TypeScript 声明](index.d.ts) 定义每种运行方式允许的字段组合。SDK 的 `check` 还会检查入口文件、权限顺序、摘要和签名。
- 声明会随原包一起校验。需要改动时，在源码中修改、递增插件版本并重新打包。签名驱动还要重新签名。不要在上传时改写已打包的清单。

## 必填字段

| 字段 | 规则 |
| --- | --- |
| `schemaVersion` | 固定字符串 `"1.3"`，与插件版本分开判断。 |
| `minAppVersion` | 最低 ConnBase 客户端版本，完整 SemVer，最多 64 字符，例如 `2.0.0-beta.4`。低于此版本时无法安装或运行。 |
| `id` | 最长 100 字符，小写字母或数字组成的段，用单个点或短横线分隔。首段不能是 `builtin`、`connbase`、`binlog`。 |
| `version` | 插件自己的 SemVer 版本号，最多 64 字符，例如 `1.0.0`。 |
| `kind` | 签名驱动和自定义协议使用 `connector`，其他运行方式使用 `tool`。 |
| `name`、`description` | 非空文本，分别最多 64 和 512 字符，无首尾空白或控制字符。 |
| `targets` | 两类 Binlog 工具填 `["mysql"]`。有连接角色的工具按声明顺序合并各角色的目标，按第一次出现去重。其余填 `[]`。 |
| `permissions` | 按下表精确填写，未申请权限时为 `[]`。 |
| `extension` | 仅含 `runtime` 对象、`ui` 和 `ai` 两个布尔值。 |

可选的 `author` 最多 100 字符。使用公开署名。清单、示例与插件代码不要包含真实主机、账号、密码、令牌或私钥。

## 第三方工具签名

`kind` 为 `tool` 时可以使用 `publisher`。此时必须显式填写 `author`，并在 CBP 中提供 `publisher.ed25519`。下面是清单中的字段示意，须改用自己的标识、指纹和源码仓库。

```text
"id": "yourname.format",
"author": "Your Name",
"publisher": {
  "keyId": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "githubUrl": "https://github.com/yourname/format",
  "giteeUrl": ""
}
```

三个字段都必填。`keyId` 是 Ed25519 公钥 SPKI DER 的 SHA-256，以 64 位小写十六进制表示。至少一个仓库非空，使用 GitHub 或 Gitee 的 HTTPS 公开仓库首页，不带凭据、`.git`、分支或参数。`drivers`、`tools`、`connbase`、`builtin`、`binlog` 及其以点或连字符分隔的子标识不可用于作者签名。

签名不改变权限。驱动仍须独立的官方签名，协议连接器也不能使用工具作者签名。没有 `publisher` 的本地开发工具不能附带作者签名或占用已审核工具的标识。`schemaVersion`、插件版本、最低客户端版本与发行目录序号分别校验。

## 运行方式和匹配规则

| `extension.runtime.type` | 入口或配置 | 基础权限 | 如何选择连接 |
| --- | --- | --- | --- |
| `connector` | `driver.cjs`，声明 `driver`、`defaultPort`、`profile` | 无 | 驱动 ID 和能力决定可用工具 |
| `binlog` | `entry: "index.mjs"` | `binlog:read:mysql` | 需要 MySQL 和 `mysql.binlog.read` |
| `binlog-filter` | `filter` 至少指定 database、table、operation 之一，无脚本 | `connector:read:mysql` | 同上 |
| `protocol` | `entry: "index.mjs"`、端口、TLS 开关，可声明设备型号 | `network:connection` | 用户指定单一 TCP 或 TLS 端点 |
| `quickjs`、`wasm` | `entry` 分别为 `index.mjs`、`index.wasm` | 无 | 独立运行 |
| `quickjs`、`wasm` 带 `bindings` | 与上行相同，每个角色必须单独授权 | `connections:bind` 和所需的读取权限 | 按驱动、能力和已保存连接的来源匹配 |
| `pipeline` | `steps` 指定 2 至 8 个标识唯一、版本精确的独立计算插件 | 无 | 检查同来源的组合成员 |
| `stdio` | `service` 为服务标识，`protocolVersion` 必须为数值 `1` | `process:local` | 手动绑定[本机程序](../docs/PLUGIN_API_1_3.md#本机程序)，不访问宿主连接 |

`connector`、`protocol`、`binlog`、`binlog-filter` 的 `ui` 和 `ai` 必须为 `false`。`stdio` 禁止开启 AI。按启用的功能在基础权限后依次追加 `ui:panel`、面板服务列表和 `ai:tool`。面板需要 `panel.html`。用户分别授权各项服务和 AI 调用。

只有带面板、无连接绑定的 QuickJS 或 Wasm 工具可声明 `extension.runtime.services`。`permissions` 在 `ui:panel` 后按相同顺序列出相同服务。例如只读取文件时，声明 `services: ["files:read"]` 和 `permissions: ["ui:panel","files:read"]`。复制文件需要再申请 `files:write`。按需选择下列服务。

| 用途 | 服务 | 授权和范围 |
| --- | --- | --- |
| [面板全屏](../docs/PLUGIN_API_1_3.md#面板环境与资源) | `panel:fullscreen` | 授权后仅允许前台面板响应用户点击。按 Esc 退出。 |
| 本机偏好 | `storage:local` | 只保存当前包的面板设置。 |
| 工作区事件 | `events:connections`、`events:queries`、`events:transfers`、`events:ai`、`events:plugins` | 分别授权和订阅。接收模型任务状态不会赋予 AI 调用工具的权限。 |
| 剪贴板 | `clipboard:read`、`clipboard:write` | 读写分别授权，每次操作需要用户确认。 |
| 本地文件 | `files:read`、`files:write` | 读取用户选择的文件或确认拖入的文件夹，分块保存到用户指定的位置。只对当前面板的临时文件标识有效。 |
| [受限联网](../docs/PLUGIN_API_1_3.md#面板受限联网) | `network:https://api.github.com` 等 | 每个来源单独授权，每次请求前需确认。最多 64 个不同的 HTTPS 来源。 |
| [打开网页](../docs/PLUGIN_API_1_3.md#在系统浏览器打开网页) | `browser:https://github.com` 等 | 最多 8 个 HTTP 或 HTTPS 来源。逐项授权，每次确认后交给系统浏览器。 |
| [工作台](../docs/PLUGIN_API_1_3.md#工作台联动与浮窗) | `workspace:tabs` | 打开本包已声明的工作台和子面板，读写标题或关闭当前面板。 |
| 置顶浮窗 | `workspace:floating` | 打开、聚焦、移动、调整与关闭本包的浮窗。每个工作台入口最多一个。 |
| 选择文件服务 | `workspace:files` | 主窗口让用户选择独立服务或已连接的文件服务，新标签仍需授权。面板不会得到任何文件权限。 |
| [预填连接编辑](../docs/PLUGIN_API_1_3.md#预填已保存的连接) | `connections:edit` | 用户选择已保存连接后取得字段说明，提供待核对的草稿。不能读取原值、选择其他连接或直接保存。 |
| [AI 会话与推荐问题](../docs/PLUGIN_API_1_3.md#面板发起-ai-会话) | `ai:conversation` | 提交问题与数据快照供用户核对。只允许当前面板提供推荐，模型调用本插件仍须另行声明和授权 `ai:tool`。 |

执行 `node cli.cjs init notes --workspace` 可生成[完整示例](../examples/sdk/workspace/manifest.json)。使用 `openPanel`、`openFloating` 或 `openWorkbench` 指定入口时，标识必须出现在本工具的 `runtime.views` 中，且 `slot` 为 `workbench`。`result` 和 `task` 不能作为目标。

用 `node cli.cjs init links --browser` 生成浏览器示例。只写规范来源，省略默认端口。支持完整 IPv4 和带方括号的 IPv6 地址。拒绝尾斜杠、路径、用户信息、通配符、查询和片段。打开网页不授予读取网页或代发 HTTPS 请求的能力。

用 `node cli.cjs init repo --network` 生成示例。使用小写 ASCII 公网域名，省略尾斜杠与默认端口。非默认端口视作不同来源。禁止通配符、凭据、路径、查询、片段、IP 和本地保留后缀。JSON Schema 用于检查结构和格式，打包前用 CLI 核对来源数量、内容及顺序。

不使用面板服务时省略 `services` 和对应权限。空数组、重复值、未知服务、缺少面板、权限增减或顺序不符均会被拒绝。用 `node cli.cjs init settings --panel-state`、`node cli.cjs init monitor --observe`、`node cli.cjs init note --clipboard` 或 `node cli.cjs init transfer --files` 生成示例，使用 `node cli.cjs check transfer` 核验声明与权限顺序。

### 插件语言与包内资源

[行长分析清单](../examples/sdk/panel-resources/manifest.json)同时声明两个可选的顶层字段。用 `node cli.cjs init chart --panel-resources` 生成可运行的示例。

`localizations` 按语言放置译文，最多 16 种。键由两到三个小写字母、可选的四字母文字代码和可选地区组成，例如 `en`、`zh-CN`、`zh-Hant-TW` 和 `es-419`。按设置的完整语言键查找，缺少的文字沿用原文。每个对象至少填一项。文本不能留空、首尾带空白或包含控制字符。

| 翻译位置 | 键与内容 |
| --- | --- |
| `name`、`description` | 插件名至多 64 个字符，说明至多 512 个字符。 |
| `views`、`bindings` | 按已声明的视图 ID 或绑定角色写标签，最多 64 个字符。同一位置的视图名不能重复。 |
| `actions`、`filesystems` | 按连接器表单操作或文件服务 ID 写标签，最多 64 个字符。 |
| `fields` | 按表单字段 key 写 `label`、`description`，上限分别为 64、256 个字符。文本、密码与多行输入可翻译 `placeholder`，最多 128 个字符。单选和下拉框可在 `options` 里按既有选项值写标签，最多 64 个字符。 |

译文只影响显示。禁止更改 ID、选项值、连接目标、权限或默认值。宿主不会自动翻译 HTML 内的文案。请依据[面板环境](../docs/PLUGIN_API_1_3.md#面板环境与资源)切换语言。

`assets` 是启用面板后可选的文件路径数组。每个文件都计入 `checksums.json`。不使用资源时省略整个字段。

- 1 至 64 个文件，每个文件非空且不超过 1 MiB。带资源的 CBP 原包和解压后总量各不超过 4 MiB，清单、普通入口和面板仍各限 64 KiB。
- 从 `assets/` 开始，最多再嵌套四层目录，完整路径不超过 160 个字符。每段以英文字母、数字或下划线开头，后续可用短横线和分隔扩展名的点。禁止目录回退、空段、Windows 设备名、符号链接和仅大小写不同的重名文件。
- 使用小写扩展名。`js`、`mjs`、`css`、`txt`、`json`、`svg` 必须是非空白 UTF-8 文本且不能含 NUL。另可使用 `png`、`jpg`、`jpeg`、`gif`、`webp`、`woff` 和 `woff2`。
- SDK 只收集清单列出的资源。包内资源多出、缺失、路径大小写不符或摘要不匹配都会被拒绝。不要打包密钥、连接配置、用户文件或调试目录。

### 工作台标签和结果视图

用 `node cli.cjs init stats --workbench` 创建[示例](../examples/sdk/workbench/manifest.json)，运行 `node cli.cjs check stats` 查看入口，再用 `node cli.cjs pack stats stats.cbp` 打包。QuickJS 和 Wasm 工具可以在 `extension.runtime` 中声明 `"views": [{"id":"characters","slot":"workbench","label":"字符统计"},{"id":"columns","slot":"result","label":"列值统计"}]`。

- `views` 可省略。声明时用数组按显示顺序列出 1 至 8 个入口，每项都要提供 `id`、`slot` 和 `label`，工作台可另列[推荐问题](#工作台推荐问题)，任务视图另需 `source` 和 `output`。对象形式、空数组、额外字段及重复标识会被拒绝。
- `id` 在包内唯一，符合 `^[a-z][a-z0-9_-]{0,31}$`。`label` 在同一 `slot` 内唯一，允许 1 至 32 个字母、汉字、数字、空格、下划线、点或短横线，首尾不留空格。请用标识判断入口，名称只用于显示。
- `workbench` 在命令面板和工具箱中按名称打开工作台。每个视图和目标各自保留输入与输出。声明 `bindings` 时，连接、表或例程菜单会固定发起菜单的角色和目标。每个角色都得授权。同一窗口和连接会话中，同一工具的同一角色共用授权。目标冲突时，须撤销并重新核对。
- `result` 接收用户核对过的一次选中行快照。输入的 `text` 是包含 `kind: "rows"`、`columns` 和 `rows` 的 JSON 文本。每次发送须单独授权。带 `bindings` 的工具只能声明工作台。
- `task` 接收桌面工具在一次成功运行后生成的[完整输出](../docs/插件数据快照.md#查看任务结果)。例如 `{"id":"report","slot":"task","label":"统计报告","source":"example.cell-stats","output":"text"}`。`source` 是确切的来源工具标识，不允许通配符。`output` 取 `text`、`json` 或 `table`。两者同时匹配时才显示入口。接收方不能声明连接角色，来源工具可以有自己的连接授权。

任务视图的 `text` 是 `TaskViewInput` 的 JSON，例如 `{"kind":"task","source":"example.cell-stats","result":{"type":"text","text":"字符数 7"}}`。完整快照最多 64 KiB。每次都要预览并授权，用户取消、关闭来源、撤权或插件失效后不能继续交付。交付的是工具输出，宿主不会额外附上输入、连接配置、原始事件页或角色令牌。输出本身可能包含原值，发布工具前请先检查。

QuickJS 在 `run({text, view})` 中用 `view.id` 和 `view.slot` 区分入口。Wasm 从原有的指针和长度读取 UTF-8 编码的 `{"text":"示例","view":{"id":"characters","slot":"workbench"}}`。普通运行时 QuickJS 不含 `view`，Wasm 直接接收 `text` 的 UTF-8 字节。始终核对输入格式，不要根据文本内容推断授权。

各视图复用包内计算入口和现有输出类型。页面由宿主渲染。声明入口不增加权限，不会触发后台运行。自定义 HTML 面板另行声明 `extension.ui: true`、`ui:panel` 并提供 `panel.html`。工作台标签和独立窗口各自创建隔离会话，均不继承当前连接。更新时不得变更已安装包的扩展声明。

### 需要已有连接的工具

用 `node cli.cjs init field-check --bound-tool` 创建完整示例。在 `extension.runtime.bindings` 声明 1 至 4 个角色。工具箱普通运行需授权全部角色，每个角色可在自己列出的驱动中任选其一。独立工具省略此字段。连接工具的 `ui` 必须为 `false`，禁止作为组合步骤。若需要 AI、MCP 或 CLI，须声明[连接动作](#连接动作)。仅当至少一个动作包含 `ai` 入口时才设 `ai: true`。SDK 的 `check` 和打包校验还会检查跨字段约束，编辑器 Schema 只做结构检查。

| 角色字段 | 约束 |
| --- | --- |
| `role` | 唯一标识，匹配 `^[a-z][a-z0-9_-]{0,31}$` |
| `label` | 不重复的界面名称，1 至 32 个字母、数字、空格、下划线、点或短横线，无首尾空格 |
| `targets` | 1 至 8 个不重复的驱动标识，使用 `postgresql` 等稳定标识 |
| `capabilities` | 0 至 16 个不重复的能力标识。选中的连接器必须全部具备。声明能力用于筛选，无法直接调用驱动方法 |
| `access` | `summary` 只收角色标识、驱动类型、要求的能力和连接的只读标志。`schema` 增加指定列名、基础类型、可空和主键标志。`rows` 同时增加所选列的原值。`plan` 增加单次确认后的预计执行计划。`routine` 增加指定函数或存储过程的标识 |

权限列表以 `connections:bind` 开头。按顺序追加 `schema:read`（`schema` 或 `routine`）、`data:read`（`rows`）、`plans:read`（`plan`），每种只写一次。若启用 AI，再追加 `ai:tool`。MySQL、PostgreSQL、SQLite 均支持 `schema`、`rows` 和 `plan`。`schema` 和 `rows` 需要 `sql.schema-session`，`rows` 还需 `sql.stream-rows`。用户在本机确认库、表、字段和行数。结构保护开启后禁止交付行值和执行计划。

`routine` 需要 `sql.catalog-search` 和 `sql.routines`。宿主按角色生成函数和存储过程的右键菜单。运行时对应角色的 `routine` 包含 `database`、`type`（`function` 或 `procedure`）、`name`，可含 `schema`、`packageName` 和 `signature`。允许重载的连接器必须用参数类型签名区分目标。授权前和每次运行前精确核对。禁止返回定义、参数名、默认值、连接标识和凭据。该角色只读标识，不获得执行权限。

`plan` 需要 `sql.catalog-search`，由宿主核对默认库。用户先授权连接和默认库，再逐次核对 SQL。用 `node cli.cjs init planner --estimated-plan` 创建示例。首次调用收到 `planRequest` 和资源上限。插件只提出原始只读查询和 `estimated` 模式。宿主生成具体语句，确认后仅在已打开的连接上获取估算信息。正式调用的 `connections` 中，对应角色含 `plan`。详见 SDK 所附 `PLUGIN_API_1_3.md` 的「预计执行计划」一节。

例如，先声明 `source` 角色允许 MySQL 或 PostgreSQL，要求读行值，再声明 `server` 角色接收 SSH 连接摘要。顶层 `targets` 需为 `["mysql","postgresql","ssh"]`，权限需为 `["connections:bind","data:read"]`。这个工具不能通过摘要在服务器上运行命令。

授权仅在当前窗口的连接会话有效。每个角色最多 32 列，读取原值每次最多 200 行，用户文本和全部结果共用 64 KiB 的 UTF-8 JSON 输入。若申请超限，主进程停止交付。选中行来自整表范围，顺序不保证。多个角色按顺序读取，不保证跨库一致快照。

### 示例一 · Binlog 分析工具

```json
{
  "schemaVersion": "1.3",
  "minAppVersion": "2.0.0-beta.4",
  "id": "example.log-count",
  "kind": "tool",
  "name": "日志计数",
  "description": "统计当前页的 MySQL Binlog 事件数。",
  "version": "1.0.0",
  "targets": ["mysql"],
  "permissions": ["binlog:read:mysql"],
  "extension": {
    "runtime": { "type": "binlog", "entry": "index.mjs" },
    "ui": false,
    "ai": false
  }
}
```

工作台从已校验的运行方式、目标和权限识别所需能力。用户可选已有连接或新建连接。工作台只列出驱动、来源和能力匹配的连接，不把工具永久绑定到某一个数据库。连接成功后先列出二进制日志，再从位置 4 最多探测一个事件。探测不会运行工具脚本或把日志事件发给插件。

### 示例二 · 提供日志读取能力的 MySQL 驱动

```json
{
  "schemaVersion": "1.3",
  "minAppVersion": "2.0.0-beta.4",
  "id": "example.mysql",
  "kind": "connector",
  "name": "MySQL",
  "description": "连接 MySQL 并提供 Binlog 读取能力。",
  "version": "1.0.0",
  "targets": [],
  "permissions": [],
  "extension": {
    "runtime": {
      "type": "connector",
      "driver": "mysql",
      "defaultPort": 3306,
      "profile": {
        "kind": "sql",
        "transport": "tcp",
        "accentColor": "#317DA6",
        "capabilities": ["mysql.binlog.read"]
      }
    },
    "ui": false,
    "ai": false
  }
}
```

`driver` 使用小写字母开头的驱动标识。PostgreSQL 使用 `postgresql`，`pg` 只是搜索词。MySQL 驱动不支持日志读取时，省略能力列表中的 `mysql.binlog.read`。声明它必须同时满足 `driver: "mysql"` 和 `profile.kind: "sql"`，适配器还须实现 `probe`、`list`、`read`、`scan`。驱动包必须包含实现并通过签名验证。

#### 文件服务声明

在签名连接器的 `extension.runtime.profile.filesystems` 中声明 1 至 8 个文件服务。每项都须声明作用范围。使用已有连接的服务填写 `scope: "connection"`，由适配器提供。无需连接的服务填写 `scope: "standalone"`，由驱动模块单独创建。两类服务可共用一个插件，标识在整个插件内唯一。文件服务与面板通过文件选择器申请的 `files:read`、`files:write` 分别授权。

```json
{
  "schemaVersion":"1.3", "minAppVersion":"2.0.0-beta.4", "kind":"connector",
  "id":"example.filebox", "version":"1.0.0", "name":"文件柜",
  "description":"本机临时文件服务，含可写工作区与只读参考目录", "author":"ConnBase",
  "targets":[], "permissions":[],
  "extension":{
    "ui":false, "ai":false,
    "runtime":{
      "type":"connector", "driver":"filebox", "defaultPort":8426,
      "profile":{
        "kind": "filesystem",
        "transport": "tcp",
        "accentColor": "#157F75",
        "capabilities": [],
        "filesystems": [
          {"id":"work","scope":"connection","label":"项目文件","rootUri":"box://work/","capabilities":["read","write","rename","mkdir","delete","download","upload"]},
          {"id":"reference","scope":"connection","label":"参考资料","rootUri":"box://reference/","capabilities":["read","download"]}
        ]
      }
    }
  }
}
```

| 字段 | 规则 |
| --- | --- |
| `id` | 同一连接器内唯一，最多 64 字符。以小写字母开头，后续为小写字母或数字，段间用单个点或短横线。 |
| `label` | 名称 1 至 60 个 UTF-16 代码单元，无首尾空白、控制或方向控制字符。 |
| `rootUri` | 固定的虚拟根目录，最长 512 字符。使用小写协议、主机标识和结尾斜杠，可含固定 ASCII 子目录，如 `box://team/docs/`。拒绝 `file`、`javascript`、`about`、`data`、`blob`、用户信息、端口、转义、查询、片段和上下级路径段。不要嵌入真实凭据或用户配置。 |
| `scope` | 仅允许 `connection` 或 `standalone`，缺失时拒绝安装。 |
| `capabilities` | 必含 `read`，可选 `write`、`mkdir`、`rename`、`delete`、`download`、`upload`。`upload` 还需声明 `write`。`download` 可独立用于只读连接。不重复，每个提供方分别核对，不能用顶层能力代替。 |

#### 纯独立文件服务

只提供独立服务时，使用 `kind: "filesystem"`、`transport: "standalone"` 和 `defaultPort: 0`。顶层能力列表为空，不能声明连接字段、默认登录值或连接操作。模块须导出 `createFilesystem`，不能提供 `createAdapter`。模板见[离线资料库](../examples/sdk/file-library/driver.cjs)。

```json
{
  "schemaVersion":"1.3",
  "minAppVersion":"2.0.0-beta.4",
  "kind":"connector",
  "id":"example.manual",
  "version":"1.0.0",
  "name":"离线资料库",
  "description":"浏览和下载随插件提供的使用说明，无需创建连接。",
  "author":"ConnBase",
  "targets":[],
  "permissions":[],
  "extension":{
    "ui":false,
    "ai":false,
    "runtime":{
      "type":"connector",
      "driver":"manual",
      "defaultPort":0,
      "profile":{
        "kind":"filesystem",
        "transport":"standalone",
        "accentColor":"#157F75",
        "capabilities":[],
        "filesystems":[
          {"scope":"standalone","id":"manual","label":"入门手册","rootUri":"manual://guide/","capabilities":["read","download"]}
        ]
      }
    }
  }
}
```

专用网络文件连接器使用 `kind: "filesystem"` 和 `transport: "tcp"`，至少声明一个跟随连接的服务。其他连接器也可提供两类服务。混合插件须同时导出 `createAdapter` 和 `createFilesystem`，适配器的 `filesystems` 只放跟随连接的服务。

用 `node cli.cjs init filebox --filesystem` 创建[完整示例](../examples/sdk/filesystem/manifest.json)。宿主在测试连接和建连时检查实际方法。分块传输由宿主选择本机文件，驱动只收发字节和虚拟地址。请求和响应见[虚拟文件服务](../docs/PLUGIN_API_1_3.md#虚拟文件服务)。

#### 连接器表单与凭据

签名连接器可以在 `extension.runtime.profile.fields` 声明专属参数。宿主仍管理连接名称、主机、端口、用户名、数据库、隧道和 TLS 等通用项。字段名只在当前驱动的参数中有效，不覆盖通用项。工具使用 `runtime.bindings` 申请已连接的会话，无权获取这些参数。

下面是完整的区域连接器清单。打开令牌认证后才会显示并要求填写访问令牌。作者还需要提供签名的 `driver.cjs`，由驱动在建连时使用这些值。

```json
{
  "schemaVersion": "1.3",
  "minAppVersion": "2.0.0-beta.4",
  "kind": "connector",
  "id": "example.regional-sql",
  "version": "1.0.0",
  "name": "区域连接器",
  "description": "根据区域及租户建立 MySQL 连接",
  "targets": [],
  "permissions": [],
  "extension": {
    "ui": false,
    "ai": false,
    "runtime": {
      "type": "connector",
      "driver": "mysql",
      "defaultPort": 3306,
      "profile": {
        "kind": "sql",
        "transport": "tcp",
        "accentColor": "#317DA6",
        "capabilities": ["connection.input"],
        "fields": [
          {"key":"tenant","type":"text","label":"租户代号","required":true},
          {"key":"region","type":"select","label":"接入区域","default":"east",
           "options":[{"label":"华东","value":"east"},{"label":"华西","value":"west"}]},
          {"key":"batch","type":"number","label":"批量上限","min":1,"max":200,"default":20},
          {"key":"clientCert","type":"file","label":"客户端证书","accept":[".pem",".crt"]},
          {"key":"auth","type":"boolean","label":"令牌认证","default":false},
          {"key":"token","type":"password","label":"访问令牌","required":true,
           "visibleWhen":{"field":"auth","oneOf":[true]}}
        ],
        "actions": [
          {"id":"refresh","label":"刷新区域参数","when":"always","writes":["batch"],
           "timeoutMs":5000,"requiresValidForm":false}
        ]
      }
    }
  }
}
```

字段数组可省略。声明时需有 1 至 24 项。每项必须有唯一的 `key`、唯一的 `label` 和 `type`。`key` 匹配 `^[a-z][a-zA-Z0-9_]{0,31}$`，不能占用对象原型成员或 `prototype`。显示名最多 48 个字符。可选的 `description` 最多 160 个字符。文本长度按 UTF-16 代码单元计算。标签、选项、提示和说明均为单行，不能有首尾空白。

| type | 取值和可选约束 |
| --- | --- |
| `text`、`textarea` | 单行最多 256 个字符，多行最多 4096 个字符。可设 `placeholder`，最多 80 个字符 |
| `password` | 单行凭据，最多 4096 个字符。只允许提示文字，不允许 `default`。密码、令牌、密钥等敏感输入必须用此类型 |
| `file` | 由用户选择一个本机文件。可选 `accept` 列出 1 至 12 个不重复的扩展名，每项为一个点和 1 至 12 个小写英文字母或数字。匹配文件名时忽略大小写。省略时可选无扩展名的文件。禁止 `default` 和 `placeholder` |
| `number` | 有符号 32 位整数。可用 `min` 和 `max` 设定闭区间 |
| `boolean` | JSON 布尔值。选择否也是有效输入 |
| `select`、`radio` | 提供 1 至 32 项 `options`。每项只有显示名 `label` 和字符串 `value`，分别最多 48 和 64 个字符，各自不得重复 |

普通字段的 `default` 只用于初始化表单，必须符合该字段的类型、选项和范围。`required: true` 表示该项显示时必填。`visibleWhen` 和 `requiredWhen` 只能引用前面的非凭据字段。条件 `{"field":"auth","oneOf":[true]}` 严格区分布尔值、整数与字符串。`oneOf` 接受 1 至 16 个不重复的合法值。可用 `{"not":条件}`、`{"allOf":[条件]}` 和 `{"anyOf":[条件]}` 组合，最多嵌套 3 层，每组 1 至 8 项。缺失或隐藏的选项不会匹配条件，对它取反也不会让下级字段出现。隐藏项不会随测试、保存或连接交给驱动。升级不能删除或更改已有字段的类型。

`createAdapter` 的首个参数是 `DriverLogin`。从 `config.driverOptions?.region` 等位置读取普通值，从 `config.driverSecrets?.token` 读取本次获准使用的凭据。未提供的字段不存在。驱动不得把这些值写入日志、诊断信息或错误消息。保存的凭据由宿主加密，编辑时只显示保存状态。改动普通参数可能改变连接目标，需重新确认并填写相关凭据。导出连接时不包含连接器专属参数及其凭据。

**文件路径按凭据管理。** 上例通过 `config.driverSecrets?.clientCert` 取得用户选择的绝对路径。选择时只显示文件名。保存后加密存放路径，再编辑时只显示保存状态。路径最多 4096 个字符，不接受相对路径、UNC 路径或带 `..` 的路径段。条件不能读取文件字段，清单也不能指定初始目录。用户取消选择时保留原值。

宿主在测试和建连前检查文件是否存在、可读且类型为普通文件。签名驱动按需读取。扩展名只用于筛选，驱动仍须检查文件内容。文件本身不会被复制进连接配置、上传或随导出迁移。移动或更换文件后应重新选择并测试。使用文件需要信任对应的签名驱动。

#### 连接器表单操作

签名连接器可以在 `profile.actions` 中声明 1 至 8 个操作。桌面按清单显示按钮，用户点击后才调用驱动包的 `runFormAction`。操作复用连接器授权、生产环境确认、凭据解密与隧道设置。驱动不会取得其他连接的会话。测试和保存连接时仍按完整表单校验。

| 字段 | 约定 |
| --- | --- |
| `id`、`label` | 必填且各自唯一。标识匹配 `^[a-z][a-z0-9-]{0,31}$`，按钮名称为最多 48 个字符的单行文本 |
| `writes` | 必填。列出可建议修改的普通字段名，不能重复。只检查状态时使用空数组。禁止写入凭据、文件路径、宿主连接属性或隐藏字段 |
| `when` | `create` 仅新建，`edit` 仅编辑，默认 `always` |
| `requiresValidForm` | 默认 `true`。设为 `false` 可在尚缺必填连接器参数时执行，已填写的值仍需有效 |
| `timeoutMs` | 1 至 120000 的整数，默认 15000。超时取消并丢弃结果 |
| `variant` | `primary`、`secondary`（默认）、`ghost` 或 `danger`。危险操作额外要求系统确认 |
| `closeOnSuccess` | 默认关闭此选项。仅无回填字段的操作可设为 `true`，按钮会标明完成后关闭表单且不保存 |

以下示例根据所选区域建议批量上限。将函数放在已实现 `createAdapter` 的驱动模块中。需要访问服务时，应使用传入的 `host` 和 `port` 访问已解析的目标，向网络请求传递 `signal`，取消时释放套接字。不要把连接配置、文件路径或凭据放进返回值或错误信息。

```js
exports.runFormAction = async ({ id, config }, signal) => {
  signal.throwIfAborted();
  if (id !== 'refresh') return { success: false };
  const batch = config.driverOptions?.region === 'west' ? 40 : 80;
  return { success: true, message: '请核对批量上限', fieldValues: { batch } };
};
```

首个参数含 `id`、`mode`（`create` 或 `edit`）、`config`（`DriverLogin`）、`host`、`port` 和 `tunneled`。只返回 `success` 布尔值、可选的单行 `message`（最多 160 个字符）与可选的 `fieldValues`（JSON 最多 16 KiB）。每个建议值都要符合声明的类型、范围及选项，字段在更新前后均须可见。任一值不合规会拒绝整组结果。执行失败时桌面只显示通用提示。

用户可以核对原值和新值后再应用到表单。操作不自动保存。更改普通参数可能需要重新填写原有凭据。编辑其他字段、切换连接器、关闭窗口、停用驱动或锁定工作区后，未应用的结果失效。

#### 连接时交互验证

只有签名驱动可在 `profile.capabilities` 声明 `connection.input`。在适配器的 `connect(signal, host)` 中调用 `await host.requestInput(spec)`，桌面会显示连接器名称、版本、连接、环境和剩余时间。连接测试和正式连接分别请求输入。不要记录回答、把回答写回连接配置，或缓存 `host` 在连接后调用。

```js
async function connect(signal, host) {
  signal.throwIfAborted();
  const code = await host.requestInput({
    kind: 'secret', title: '登录验证', prompt: '请输入一次性验证码', timeoutMs: 60000
  });
  await authenticateWithCode(code, signal);
}
```

示例中的 `authenticateWithCode` 由驱动实现。每次提问需指定 `kind` 和单行 `prompt`（1 至 300 个字符）。可选 `title` 最多 64 个字符。可选 `timeoutMs` 为 1 至 300000 的整数，默认 60000。驱动应将等待用户的时间与网络超时分开处理，取消时释放连接资源。

| `kind` | 回答 |
| --- | --- |
| `secret` | 隐藏输入，适合一次性验证码 |
| `text` | 单行明文，只适合非敏感输入 |
| `choice` | 必须提供 1 至 24 个 `choices`，每项只有 `label` 和 `value`，分别最多 80、128 个字符且各自唯一。返回所选项的 `value` |
| `confirm` | 用户主动确认后返回 `confirmed` |

文本回答需非空且最多 512 个字符。每次建连最多顺序提问 8 次。用户取消、超时、请求重叠、请求或回答无效时宿主终止本次建连。CLI、MCP 等没有交互窗口的调用如需验证会失败。验证过的连接不回显服务端版本。桌面不会把回答放入连接记录、导出或诊断。驱动运行于受信任的本机环境，仍须单独审核其数据处理。

#### SQL 工作台能力（开发版）

把支持的能力名写入 `extension.runtime.profile.capabilities`，并在 `SqlAdapter.capabilities` 提供同名实现。连接时核对清单和实现。工具只能通过宿主已授权的入口访问数据。

| 能力 | 运行时约定 |
| --- | --- |
| `sql.safe-mutations` | 值为 `true`。修改必须带完整主键和 `originalValues`，更新含每个变更字段的旧值，删除含全部非主键列的旧值。缺失原值要拒绝。原值条件和写入在同一条参数化语句内执行，每条影响行数必须为 1，否则回滚整批。缺少此能力时表格禁止写入。 |
| `sql.cancel-query` | 值为 `true`。处理 `executeQuery` 的第三个参数 `AbortSignal`，取消后不得继续执行脚本，结果标记 `cancelled`。 |
| `sql.bound-query` | 函数 `(sql, values, database?, signal?) => Promise<QueryExecutionResponse>`。单条原生参数绑定，按出现顺序逐个传值。MySQL 和 SQLite 用 `?`，PostgreSQL 用 `$1` 等，SQL Server 用 `@cb1` 等。接受文本、安全整数、有限小数、布尔及 null。最多 1,024 次引用，每个文本 16,384 个 UTF-16 单元，SQL 与 JSON 参数合计上限 4 MiB。禁止将值拼入 SQL、回显参数或原始错误。缺少此能力时拒绝带参数运行。若同时提供手动事务，还需在该事务对象上实现 `executeBound(sql, values, signal?)`，沿用当前事务的语法、取消、提交和回滚限制。 |
| `sql.manual-transaction` | 函数 `(database?: string) => Promise<SqlTransaction>`，只读连接不开放。独占事务会话提供 `active()`、`execute(sql, signal?)` 和 `finish(commit)`。执行失败、取消或失联时禁止继续提交，关闭会话不得带着事务回池。提交未获确认必须报错。 |
| `sql.stream-rows` | 函数 `SqlRowStream`。以一次只读查询读取宿主指定的字段，按列顺序校验，分批调用并等待 `push`，每批最多 128 行。取消、连接关闭、批处理或读取失败时停止并释放游标。 |
| `sql.verified-append` | 函数 `SqlVerifiedAppend`。仅可写会话使用，独占目标事务，校验主键和目标基表，等待 `produce(push)`。每批通过绑定参数追加并按主键回读比较。生产数据、写入、核验失败或在提交前取消均放弃整笔写入。提交失联时明确报告结果未知。 |
| `sql.catalog-search` | 函数 `SqlCatalogSearch(req, signal)`，只读和可写会话均需提供。`databases`、`schemas` 返回可见名称。`search` 只查系统目录，按库、可选 Schema、表或视图、对象名或列名筛选，每个命中列单独返回。按确定顺序分页，offset 为 0 到 1,000,000，limit 为 1 到 100，按多读一条计算 hasMore。关键词最多 128 个字符，按字面子串匹配，禁止原始 SQL 和筛选表达式。`resolve` 在打开之前精确复核名称和类型，PostgreSQL 必须指定 Schema。未授权的请求范围、查询失败或取消不得伪装成无匹配。遵循固定库范围和当前账号权限，处理 AbortSignal 并释放查询。 |
| `sql.routines` | 函数 `SqlRoutines(request, signal)`，配合 `sql.catalog-search` 的库名列表。按 `{action:"routines", database, query, offset, limit}` 查找可见的函数和存储过程。分页与关键词上限同表目录。按 `{action:"resolveRoutine", routine}` 核对完整标识。两者均返回 `{kind:"routines", items, hasMore}`。精确复核须返回唯一且完全匹配的标识并将 `hasMore` 设为 `false`，查无或歧义时报错。具体字段见上方 `routine` 角色。 |
| `sql.schema-session` | 函数 `SqlSchemaSession`。对已限定的单张基表调用并等待一次 `work(session)`，只读连接必须拒绝 `write:true`。范围仅含 database、schema、table 和 write。每次 `inspect()` 返回结构、对象身份和结构修订摘要（各 64 位小写十六进制 SHA-256）、可追加列与普通索引名称。身份在同表变更中稳定，修订覆盖列顺序、索引和约束，不随行值变化。`statement(step)` 与 `execute(step)` 仅接收结构化列或有序非唯一索引，必须生成同一条限定范围的语句。拒绝原始 SQL、跨表操作、并发调用和回调结束后的操作。禁止自动重试。PostgreSQL 和 SQLite 在回调完成后才提交单表，MySQL 逐步生效。 |
| `sql.schema-create` | 函数 `SqlSchemaCreate`。范围固定为 database、可选 schema、table。接受 `source`、`reference`、`probe`、`create` 四种动作，分别返回 `source`、`reference`、`missing`、`created`。创建空表需独立声明此能力。只读端只用作来源。 |
| `sql.schema-cycle` | 函数 `SqlSchemaCycle`。可写目标端按组创建互相引用的空表，详见[循环外键建表契约](#循环外键建表契约)。 |
| `sql.committed-stream` | SQLite 来源能力，值为 true，需同时提供 `sql.stream-rows`。桌面传输传入 `requireCommitted:true`，读取前后核对文件状态。发现未结束的事务时拒绝传输，不得提交或回滚用户的事务。 |
| `sql.verified-merge` | 仅可写目标连接器提供函数 `SqlVerifiedMerge`。要求完整主键。策略 `skip` 跳过已有行，`update` 跳过缺失行，`upsert` 新增或更新。除主键外只允许改动明确映射的字段。每次 `push(rows)` 必须按原顺序调用一次并等待 `observe(entries)`，提供每行的决定和全部映射列原值，缺行以 null 表示。预览 `preview:true` 不得写入。执行时在同一事务中锁定并复核原值，观察失败、回读不符、取消或 `produce` 拒绝时回滚整表。提交失联需报告结果未知。 |
| `sql.verified-replace` | 仅可写目标会话提供函数 `SqlVerifiedReplace`。整表覆盖单独声明，提供目标全量快照，删除前等待宿主复核，写入后逐批及整表回读，提交前通知宿主。详见[整表覆盖契约](#整表覆盖契约)。 |
| `sql.verified-delete` | 仅可写目标会话提供函数 `SqlVerifiedDelete`。按完整主键核对并删除右方独有记录。详见[勾选删除契约](#勾选删除契约)。 |
| `sql.verified-batch` | 仅可写目标会话提供函数 `SqlVerifiedBatch`。同库、同 Schema 的多张表在同一目标事务中接受交错写入，整批只提交一次。详见[整批事务契约](#整批事务契约)。 |

##### 整批事务契约

[adapter.ts](adapter.ts) 定义 `SqlVerifiedBatch(tables, operation, signal): Promise<string>`。宿主先预检全部表，逐表取得所需授权，重新核对原值和引用顺序，再打开写入会话。数据预检使用已有的读流和只读合并预览。没有声明这项能力时禁止改为逐表提交。

- `{action:'inspect'}` 在同一只读会话中核实目标身份、结构和表代际。返回 64 位小写十六进制摘要，绑定全部表、顺序、策略、键和字段。宿主在数据预检前后及审批前核对，不能由渲染端提交摘要。
- `{action:'apply',digest,sourceRows,work,verified}` 由宿主提供预检摘要和每张表的来源行数。必须在同一写事务里锁定所有目标后，重新核对摘要再调用 `work`，即使新表与已确认的表同名同结构也要拦截。成功提交后返回已核实的同一摘要。拒绝未知字段、旧调用形状和空摘要。

1. `tables` 按确认顺序提供 2 至 8 份 `SqlAppendRequest`，各自增加必填的 `mode`，限 `append`、`skip`、`update`、`upsert`。核对目标均不同、完整主键、映射字段、可写权限、约束及事务能力。不得关闭外键检查、提交其他会话的事务或在执行中切换库。
2. 同一事务内仅调用一次并等待 `work(push)`。宿主串行调用 `await push(index, rows, observe)`，按外键依赖可多次返回同一张表。`index` 从 0 开始，`rows` 每次 1 至 128 行。宿主限制整批合计 10 万行、100 万个映射值、32 MiB 映射数据。
3. `append` 严格追加，无需观察回调。其他策略在变更前锁定并读取目标行，每次 `push` 按传入顺序调用一次并等待 `observe(entries)`。宿主按来源行位置核对行动和原值，允许执行顺序与来源顺序不同。逐批回读。前面的表不能提前提交。
4. `sourceRows` 必填，按表顺序列出每表预检行数，包括跳过和没有变化的行。每项为非负安全整数，合计 1 至 10 万。零行表仍需加锁核对，不调用 `push`。逐表比对实际输入数，拒绝少传、多传、重复主键、并发或过期的调用。取消、回读不一致、写入或回调失败时放弃整个事务。所有表均处理成功且 `work` 返回后，提交前同步调用一次 `verified()`。只有提交成功才可正常返回。无法核实提交结果必须报告未知，不能重放。

验收应覆盖互指但可交错写入的行、真正的循环等待、同名重建、最后一组约束冲突和写到一半的取消。操作见[跨库传输](../docs/跨库传输.md#整批事务)。

##### 勾选删除契约

[adapter.ts](adapter.ts) 的 `SqlVerifiedDelete(req, beforeCommit, signal)` 返回覆盖目标表身份和结构的 64 位小写十六进制摘要。每个阶段均须核实名称、完整主键、全列集合、基表、并发保护能力及无触发器、无双向外键。无法安全判断时拒绝操作。

- `inspect` 只取摘要，禁止提供行或旧摘要。宿主在读取对比数据前调用。
- `preview` 和 `apply` 额外要求 `expected` 与 `rows`，分别为上述摘要和按物理列名保存的完整目标原值。每批 1 至 500 行、最多 8 MiB，键不得重复或为空。预览与提交均须比对摘要和每一行的全部值，拒绝精度损失和不支持的值。预览不得写入。
- `apply` 在同一事务或受保护的文件副本内先锁定、核对全部行，再按完整主键参数化删除，每次必须恰好影响一行并回读确认缺失。提交前仅调用一次 `await beforeCommit()`，确认宿主复核通过且任务未取消。失败或取消回滚，提交回执丢失要明确报告结果未知。

##### 整表覆盖契约

[adapter.ts](adapter.ts) 定义 `SqlVerifiedReplace(req, review, verified, signal): Promise<void>`。清单声明 `sql.verified-replace`，可写适配器在 `capabilities` 的同名键实现函数，只读会话不提供该函数。严禁把覆盖作为追加、合并的策略值或在能力缺失时改用普通 SQL 执行。

1. **核实范围**　`req` 只含 `database`、可选 `schema`、`table`、`fields`、`keys` 和布尔值 `preview`。`fields` 为全部目标列，`keys` 为完整主键，逐一核对真实表结构。拒绝筛选、原始 SQL、重复或遗漏字段，以及无法排除触发器、生成列、入站或出站外键副作用的目标。
2. **删除前复核**　在隔离的目标会话中按主键稳定排序，读取全部旧记录，调用并等待一次 `review({identity, rows})`。`identity` 为非空字符串，须能核对目标对象及结构修订。`rows` 为按目标字段名组织的 `SqlBatch`，允许空数组。预览与执行各自读取，执行时从读旧值到提交须防止并发改写或插入。宿主核对身份及全部旧值，回调拒绝时停止。
3. **只读预览**　`preview: true` 时，`review` 必须返回 `undefined`。释放快照，不得写入或调用 `verified`。宿主负责分页和用户确认，连接器无需跨预览持锁。
4. **执行覆盖**　`preview: false` 时，`review` 返回非空的完整拟写 `SqlBatch`。先验证全部拟写值，再执行事务内的 `DELETE` 并核对删除行数。禁止 `TRUNCATE`。每批最多 128 行，绑定参数写入并按主键回读。最后再核对整表的记录数和全部字段值。原记录、拟写记录各限 10 万行、100 万个单元格、32 MiB，拒绝空主键、重复主键和不能无损核对的值。
5. **提交边界**　全部回读一致后，在提交前同步调用一次 `verified()`。宿主据此切换到提交阶段。处理 `AbortSignal`，提交前取消、校验失败或回调抛错都要回滚整个目标事务或丢弃 SQLite 私有副本。只有提交确认后才可正常返回。无法确认提交时抛出以「提交结果未知」开头的错误，禁止自动重放。

来源需要 `sql.stream-rows`，SQLite 另需 `sql.committed-stream`。两端都是 SQLite 时须使用独立文件。MySQL 和 PostgreSQL 来源还需 `sql.schema-session` 以核实基表身份和修订。同引擎、同库、同 Schema 的同名表还要核对目标身份，禁止两个连接指向同一张表。PostgreSQL 来源启用行级安全时必须拒绝。

在 ConnBase-Plugins 仓库运行 `pnpm exec vitest run connectors/replaceRows.test.ts connectors/mysql/verifiedReplace.test.ts connectors/postgresql/verifiedReplace.test.ts connectors/sqlite/verifiedReplace.test.ts`，验证预览与执行的回调顺序、取消、回读失败和各驱动的目标限制。运行 `pnpm test:connectors` 核对清单、可写实现和只读会话。签名包还须按桌面仓库的《跨库传输》执行实库验收。

##### 建表契约

建表契约见 [adapter.ts](adapter.ts) 中的 `CreateRequest`、`CreateDefinition` 和 `CreateResult`。

1. `source` 读取可完整重现的基表，返回对象身份、结构修订摘要和定义。定义按原序列出 1 至 512 个列的名称、类型、可空性和必填的 `defaultValue`，`primaryKey` 按键顺序列出列名。仅 MySQL 携带 `mysql.charset` 与 `mysql.collation`。遇额外约束或无法复现的属性必须拒绝。
2. 无默认值时 `defaultValue` 为 `null`。常量仅接受 `{kind, value}`，如 `{"kind":"number","value":"-12.30"}`。保留十进制文本，不经过 JS 浮点转换。`text` 传解码后的原字符串，布尔值仅限 PostgreSQL 的 `"true"` 或 `"false"`。值最多 4096 个 UTF-16 码元，拒绝控制字符、双向文本控制符和无法按列类型精确表示的值。禁止拼接目录返回的默认表达式或求值。文本生成 SQL 时单引号双写。
   - 原生日期时间默认值传 `{"kind":"clock","value":"CURRENT_TIMESTAMP","precision":null}`。仅允许固定枚举，未指定精度时字段值为 `null`。字符串常量即使与关键字同名也用 `text`。不传函数调用原文，不在预览时求值。宿主和连接器分别校验列类型与枚举并生成 SQL。
   - MySQL 的 DATETIME 和 TIMESTAMP 仅允许 `CURRENT_TIMESTAMP`，精度须与列一致，使用 `null` 或 1 到 6 的整数。仅当列有同精度的 `ON UPDATE CURRENT_TIMESTAMP` 时在列上附加 `updateClock: true`，不传 `false`。可单独设置更新规则。
   - PostgreSQL 的 DATE 使用 `CURRENT_DATE`。带或不带时区的 TIME 使用 `CURRENT_TIME`、`LOCALTIME`，TIMESTAMP 使用 `CURRENT_TIMESTAMP`、`LOCALTIMESTAMP`。这四项可指定 0 到 6 的整数精度。时间戳还接受 `now` 或 `transaction_timestamp`，不带精度，生成时限定在 `pg_catalog`。
   - SQLite 的 TEXT、DATE、TIME、DATETIME、TIMESTAMP 只接受 `CURRENT_DATE`、`CURRENT_TIME`、`CURRENT_TIMESTAMP` 三种日期时间默认值，不带精度。
3. `indexes` 每项为 `{"name":"ux_region_sku","columns":["region","sku"],"unique":true}` 这样的对象，普通索引传 `false`。按名称的 UTF-16 码元升序排列，以下两种引擎需保留唯一键冲突的检查顺序。MySQL 先按 `SHOW CREATE TABLE` 顺序列出所有唯一键，再按名列出普通索引。SQLite 保留按名排序后的普通索引位置，剩余位置按来源 `PRAGMA index_list` 的 `seq` 降序依次填入独立唯一索引。若无法复现主键和唯一约束的相对顺序，拒绝生成。每个索引按键序保留列名，不能重复。MySQL 限 1 至 16 列，PostgreSQL 和 SQLite 限 1 至 32 列。
4. `uniqueConstraints` 每项仅含 `name`、`columns`，不重复列出其内部索引。PostgreSQL 传约束名称并按名升序。SQLite 按声明顺序，无名称传 `null`。MySQL 的唯一键归入 `indexes`，此处恒为空数组。两类合计每表最多 32 项。`primaryKey`、`indexes`、`uniqueConstraints` 均必填，没有时传空数组。不支持的索引及约束须拒绝。
5. `foreignKeys` 必填，每表最多 32 项，没有时传空数组。例如 `{"name":"fk_parent","columns":["tenant","code"],"table":"catalog","references":["tenant","id"],"onDelete":"CASCADE","onUpdate":"RESTRICT"}`。引用属于当前库与 Schema，子列、父列按位置一一对应。只允许完整主键或唯一键。动作是 NO ACTION、RESTRICT、CASCADE、SET NULL 或 SET DEFAULT，MySQL 禁止 SET DEFAULT。MySQL 与 PostgreSQL 按外键名升序，SQLite 按声明顺序，匿名外键仅 SQLite 允许，名称传 `null`。源定义使用实际父表名，宿主根据表对改写引用和自引用。拒绝缺失的父表映射和无法复现的约束。跨表循环只能通过成组建表处理。
6. `probe` 接收定义，无须提前创建父表。核实可写范围、权限、表与索引名称可用性，返回目标身份、限定表名的单条建表语句 `sql` 及有序数组 `indexSql`。MySQL 将各 `KEY` 或 `UNIQUE KEY` 内联到 `sql`，`indexSql` 固定为空数组。其他两种引擎唯一约束放进建表语句，独立索引每项一条语句。不得将目录读取失败解释为目标缺失。身份和修订均为 64 位小写十六进制摘要。宿主独立重建并逐字核对全部语句。
7. `reference` 接收与 `source` 相同的数据库、Schema 和表名，仅读取明确指定的目标父表，拒绝只读目标连接。核实结构和引用权限后返回 `{kind:"reference", identity, revision, definition}`。已有表可以非空，不能通过扫描或导出业务行生成证明。宿主核验源父表和目标父表两端的完整唯一键、顺序与类型，保存预览时的结构快照。未被任何子表使用的引用无效。
8. `create` 必须提交 `parents` 数组，按外键首次出现顺序列出外部父表，去重并排除自引用。没有时传空数组。本次新建的父表传 `{kind:"created", table, identity, definition}`，证据来自创建回执，要求仍为空表。明确复用的父表传 `{kind:"existing", table, identity, revision, definition}`，证据来自 `reference`，允许有数据。缺少 `kind`、键序不符、夹带其他字段或使用过期证据时必须拒绝。驱动在建子表时复查父表身份和定义，已有父表还要核对修订。不得修改已有父表或关闭外键检查。
9. `create` 同时核对范围、定义、预期身份 `expected`、已审核的 `sql` 与 `indexSql`。重做目标探测并独立重建语句，逐条执行，提交前检查取消信号。拼接文本只供展示。禁止覆盖、使用 `IF NOT EXISTS` 或自动重试。创建后回读对象身份、完整定义和行数，只有验证一致且 `rows: 0` 才能确认成功。结果无法核实时禁止自行删除目标。

例如更新一行可传入 `{ "type":"update", "primaryKeys":{"id":7}, "originalValues":{"city":null}, "changes":{"city":"苏州"} }`。不要把真实数据、密码或会话标识写入清单和日志。

#### 循环外键建表契约

可写的 MySQL、PostgreSQL、SQLite 连接器可单独声明 `sql.schema-cycle`，同时须支持 `sql.schema-create`。同一引擎、库和 Schema 内的 2 至 8 张新表必须能沿外键互相到达。单表自引用使用普通建表。循环组在部署预览、勾选、授权和提交中不可拆分。宿主根据外键计算分组，先处理组外依赖，再按用户添加顺序处理组内表。

1. 传入 `CycleRequest` 的 `database`、可选 `schema`、有序 `members` 与 `action`。成员必填 `table`、完整 `definition`、按完整定义执行单表探测取得的 `expected` 缺表身份、`sql`、`indexSql` 与 `alterSql`。所有引用写成映射后的目标表名。索引和建表合计为一个审阅步骤。
2. SQLite 在建表时内联全部外键，`alterSql` 为 `null`。其他两种引擎的建表语句保留自引用和组外外键，暂不声明组内跨表外键。全组建表与索引先完成，随后按相同顺序执行每表一条 `ALTER TABLE`，补齐组内跨表外键。驱动独立重建并比对语句、校验依赖和名称，禁止执行未经核验的 SQL。
3. `probe` 仅核对，成功返回 `{kind:"ready"}`。`create` 还须传入 `parents`，按成员和外键首次出现顺序列出全部组外父表证明，格式与普通建表一致。执行时再检查全部目标和父表。只在整组生效并核实后返回 `{kind:"created",tables}`。每项按成员顺序包含 `table`、新 `identity`、完整 `definition` 和 `rows:0`。
4. 可核实部分结果时返回 `{kind:"partial",statuses}`，数组长度和顺序必须匹配所有审阅步骤。MySQL 允许前缀 `applied`、一个 `failed` 或 `unknown`，其后均为 `not-run`。PostgreSQL、SQLite 仅在确认回滚后用 `rolled-back` 标注已撤销的步骤，其后可有一个 `failed` 及剩余的 `not-run`。提交结果未知、回执丢失或顺序异常时宿主将整组标为未知。不得生成传输授权、补做或自动删表。
5. 成功后另行回读并申请数据传输。含循环组的建表交接必须整组选择并单独核准整批事务，建表审批不授予写入数据的权限。

### 示例三 · 声明适配 ESP32 的网络协议

```json
{
  "schemaVersion": "1.3",
  "minAppVersion": "2.0.0-beta.4",
  "id": "example.sensor",
  "kind": "connector",
  "name": "传感器报文",
  "description": "处理运行指定固件的传感器报文。",
  "version": "1.0.0",
  "targets": [],
  "permissions": ["network:connection"],
  "extension": {
    "runtime": {
      "type": "protocol",
      "entry": "index.mjs",
      "defaultPort": 8443,
      "tls": true,
      "deviceModels": ["ESP32", "ESP32-S3"]
    },
    "ui": false,
    "ai": false
  }
}
```

只有 `protocol` 允许声明 `deviceModels`。未限定型号时省略该字段。提供时填写 1 至 8 个不重复的型号，区分大小写，每项 1 至 40 字符，以英文字母或数字开头，其余部分还允许点、下划线和短横线。型号只供展示和搜索，无法证明固件兼容，也不会增加网络权限、串口支持或自动识别设备。作者必须实现对应的报文编解码并自行验证。现行升级规则要求相同 ID 的扩展配置不变，变更协议型号、端口或 TLS 设置需要新 ID。

## 工作台推荐问题

参见[批次耗时分析清单](../examples/sdk/panel-ai/manifest.json)。无连接绑定的 QuickJS 或 Wasm 工具开启 `ui` 并同时声明 `workspace:tabs` 与 `ai:conversation` 后，可以在 `runtime.views` 的 `workbench` 项内增加 `recommendations`。该数组含 1 至 20 项。没有默认推荐时省略此字段。

每项只包含 `id`、`label`、`prompt` 及可选的 `order`。标识以小写字母开头，只含小写字母、数字、短横线或下划线，最长 32 位，同一入口内不得重复。标签限单行 200 个字符，问题最多 32000 个字符。顺序为 -1000000 至 1000000 的整数，省略时为 0。占位符如 `{{resource.name}}` 和 `{{items.0.status}}` 从[面板当前快照](../docs/PLUGIN_API_1_3.md#面板发起-ai-会话)取值。

## 计算动作

要为同一个工具提供多种计算，在 `extension.runtime.actions` 中声明 1 至 16 个动作。参见[样本指标清单](../examples/sdk/actions/manifest.json)和[实现](../examples/sdk/actions/index.mjs)。支持 QuickJS 和 Wasm 工具。连接器表单里的 `profile.actions` 用于刷新配置参数，不能用作计算动作。

独立动作只含以下五个字段。带连接角色的动作还必须声明 `roles`。插件声明哪些入口可以申请权限，用户再按动作和入口逐一授权。声明动作后，AI、MCP 和 CLI 不再提供该插件的通用文本调用。

| 字段 | 约束 |
| --- | --- |
| `id` | 同一工具内唯一，匹配 `^[a-z][a-z0-9_]{0,23}$` |
| `label`、`description` | 非空单行，分别最多 48 和 256 个 UTF-16 代码单元。请写明操作和结果的含义 |
| `channels` | 从 `ai`、`mcp`、`cli` 中选一项或多项，不得重复。至少一个动作含 `ai` 时必须设 `extension.ai: true` 并声明 `ai:tool`，否则设为 `false` 并省略该权限 |
| `inputSchema` | 下表中的 JSON Schema 子集，根节点为对象。每个节点可有单行 `description`，最多 256 个 UTF-16 代码单元 |

| `type` | 允许的约束 |
| --- | --- |
| `object` | 必填 `properties` 和 `additionalProperties: false`。最多 32 个字段，字段名匹配 `^[A-Za-z][A-Za-z0-9_]{0,47}$`。可选 `required` 只能列出已声明字段且不得重复 |
| `array` | 必填 `items`。可选 `minItems`、`maxItems` 均在 0 到 1024 之间，最多 1024 项 |
| `string` | 可选 `minLength`、`maxLength` 按 Unicode 码点计算，取值 0 到 65536。可选 `enum` 含 1 至 64 个符合长度限制的不同非空单行字符串，每项最多 128 个 UTF-16 代码单元 |
| `number`、`integer` | 可选 `minimum`、`maximum` 均含边界。数值须有限，整数及其边界须在 JavaScript 安全整数范围内 |
| `boolean` | 只接受布尔值 |

根节点深度为 0，最大深度 5，最多 128 个模式节点。动作标识和各层字段禁用 `__proto__`、`prototype`、`constructor`、`connectionId`、`connectionName`、`lifecycle`。不支持未列出的关键字、默认值和类型转换。调用须显式传入 JSON 对象，参数最多 65536 个节点，序列化后最多 64 KiB。即使所有参数均为可选项，空参数也应传 `{}`。

对于独立动作，宿主先核对授权并校验参数，再向 `run` 传入 `action`、`arguments` 和空字符串 `text`。Wasm 入口读取同样的 JSON。桌面工具箱仍可独立传入 `text`，此时没有动作字段。返回值见[执行接口](../docs/PLUGIN_API_1_3.md#执行接口)。

### 连接动作

用 `node cli.cjs init metrics --bound-actions` 创建[连接数值统计](../examples/sdk/bound-actions/manifest.json)。清单须同时声明 `runtime.bindings` 与 `runtime.actions`。每个动作的 `roles` 按输入顺序列出 1 至 4 个已声明的角色标识，禁止重复、空列表和未知角色。例如 `["source"]` 只读取当前授权的样本，即使工具还声明了其他角色。独立动作禁止包含 `roles`。

- 授权时先为每个角色选定连接和读取范围，再为对应动作与调用入口确认这组目标。同一角色可分别绑定多条连接。重新授权同一连接的同一角色会使依赖原授权的动作失效。
- 调用时宿主验证目标与参数。它将 `BoundActionInput` 序列化为 UTF-8 JSON，通过 QuickJS 的 `text` 或 Wasm 输入字节传入。解析结果为 `{kind:"connections", action, arguments, connections}`，其中 `connections` 只含所需角色，顺序与 `roles` 一致。工具箱普通调用传入 `{kind:"connections", text, connections}`。参见[两种输入的处理](../examples/sdk/bound-actions/index.mjs)。
- 输入总计最多 64 KiB。宿主不会把授权令牌、连接 ID、地址或凭据放进角色数据。参数与所选字段的值仍可能含敏感信息。动作输出可能发送给模型或持有桥接令牌的客户端。请按最小范围申请权限，优先返回统计结果。
- 每次调用重新核对连接会话、版本和范围。`plan` 仍需用户逐次核对语句。撤销、锁定、重连或切换结构保护后必须重新授权动作。

## 打包前验证

在解压后的 SDK 目录运行以下命令。源码开发者先在仓库根目录执行 `pnpm build:sdk`，再进入 `dist-sdk`。

```sh
node cli.cjs init my-reader --binlog
node cli.cjs check my-reader
node cli.cjs pack my-reader my-reader.cbp
node cli.cjs check my-reader.cbp
```

第一步会生成清单和可运行入口。`check` 和 `pack` 的结果会列出已校验的目标和权限，驱动包还会显示驱动标识和能力，声明设备型号的协议包会显示型号。修改清单后再执行后续命令。开发网络协议可用 `node cli.cjs init my-device --protocol` 生成独立模板。签名驱动源码的校验和打包还需要签名环境，检查已签名的 CBP 无需私钥。

| 失败示例 | 应如何修正 |
| --- | --- |
| Binlog 工具填 `targets: ["postgresql"]` | 当前 Binlog 运行方式仅接受 `["mysql"]`。 |
| PostgreSQL 连接器声明 `mysql.binlog.read` | 移除不适用的能力，按驱动实际实现声明。 |
| 在 `targets` 填 `ESP32` 或添加顶层 `tags` | 在自定义协议的 `runtime.deviceModels` 中声明型号。 |
| `deviceModels: []` 或 `["ESP32", "ESP32"]` | 不限定型号则省略字段，有限定则去重。 |
| 只改插件 `version` 就声明支持新版清单 | 插件版本和清单版本独立。使用当前的 1.3 清单并通过 SDK 校验。 |

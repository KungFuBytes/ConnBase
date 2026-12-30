# ConnBase 可选插件

官方插件免费开源。按[从源码安装](../../README.md#从源码安装)克隆含子模块的项目，运行 `pnpm install --frozen-lockfile` 和 `pnpm setup:plugins`，从发行页下载并校验 12 个连接器和 4 个工具到本目录。也可在 [GitHub](https://github.com/KungFuBytes/ConnBase-Plugins) 或 [Gitee](https://gitee.com/chaolemen/connbase-plugins) 按需下载，核对该版本的 SHA-256。

在桌面端进入「扩展中心」，点击「导入本地插件」，选择单个 `.cbp` 文件。核对名称、权限后确认安装。每个包独立安装和卸载，包中不含连接地址、账号或测试数据。

## 连接器

连接器 2.0 起，每个包都携带实际驱动和依赖。桌面端验签并确认安装后，才能在工作台新建连接。SQLite 使用本机文件。其他连接器的默认端口可在新建连接时修改。通过 SSH 跳板机连接数据库需要同时安装并启用数据库连接器和 `ssh.cbp`。

| 连接器 | 插件包 | 默认端口 |
| --- | --- | --- |
| MySQL / MariaDB | mysql.cbp | 3306 |
| PostgreSQL | postgresql.cbp | 5432 |
| SQLite | sqlite.cbp | 本机文件 |
| 人大金仓 | kingbase.cbp | 54321 |
| openGauss | opengauss.cbp | 5432 |
| OceanBase | oceanbase.cbp | 2881 |
| ClickHouse | clickhouse.cbp | 8123 |
| SQL Server | mssql.cbp | 1433 |
| MongoDB | mongodb.cbp | 27017 |
| Redis | redis.cbp | 6379 |
| Elasticsearch | elasticsearch.cbp | 9200 |
| SSH / SFTP | ssh.cbp | 22 |

## 工具

- **binlog.cbp** 需要启用声明了 `mysql.binlog.read` 能力的连接器（例如 `mysql.cbp`）并建立连接。选取日志文件和读取位置，按对象、操作统计当前页的事件数、字节数和起止位置。输入关键字可筛选库名、表名或操作。事件数和受影响行数可能不同。
- **json.cbp** 打开面板可格式化或压缩 JSON，保留长整数、重复键和原始顺序。
- **url.cbp** 打开面板可编码或解码单个 URL 参数值。
- **base64.cbp** 打开面板可在 UTF-8 文本和 Base64 之间转换。

三个文本工具都在本机处理，单次请求含操作指令最多 64 KiB，返回结果最多 256 KiB。常规运行入口默认格式化或编码。需要反向转换时，第一行写 `!compact`（JSON）或 `!decode`（URL、Base64），第二行开始写原文。若原文本身以指令开头，可通过面板处理。

## 修改插件

源码按插件分别放在 `plugins/connectors/<名称>/` 和 `plugins/tools/<名称>/`。每个目录有独立清单和入口。MySQL 协议和 PostgreSQL 协议的共用实现位于 `plugins/drivers/`，构建时分别打入对应连接器，用户无需另装依赖包。

`plugins/` 为 Git 子模块。请在独立插件仓库的 `dev` 分支开发，按[独立插件开发](../../docs/独立插件开发.md)使用 SDK 构建、校验并试装。修改后重新分发应递增对应插件版本。达梦仅提供适配器源码，禁止随项目再分发达梦驱动。

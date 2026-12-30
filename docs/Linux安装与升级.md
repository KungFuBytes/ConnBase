# Linux 安装与升级

使用对应版本、架构的安装包。下面以 x64 为例。DEB 的架构标识为 `amd64`，RPM 和 AppImage 为 `x86_64`。命令中的文件名请换成本机实际路径。发布页没有该平台附件时，可在公开仓库按 [打包安装](../README.md#打包安装) 本地构建。开发验收包不作为正式发行包。

## 安装和打开

1. 从可信来源取得安装包。有发布摘要时，运行 `sha256sum 文件名` 核对 SHA-256。有差异就停止安装。
2. 只选下面一种方式。安装系统软件包时按需提权，打开桌面程序时使用普通用户。
3. 在图形会话中解锁系统密钥环。打开「连接工作台」，在扩展中心检查随包插件。首次使用可选择 SQLite，新建一个本地文件，测试连接后执行 `SELECT 1`。

| 安装方式 | 执行命令 | 打开程序 |
| --- | --- | --- |
| Debian 系 | `sudo apt install ./ConnBase-deb-版本-amd64.deb` | 从应用菜单打开，或运行 `connbase` |
| Fedora 系 | `sudo dnf install ./ConnBase-rpm-版本-x86_64.rpm` | 从应用菜单打开，或运行 `connbase` |
| AppImage | `chmod u+x ./ConnBase-AppImage-版本-x86_64.AppImage` | 直接运行 `./ConnBase-AppImage-版本-x86_64.AppImage` |

出现安全存储错误时，先解锁当前桌面会话的 GNOME Keyring 或 KWallet。保留原工作台文件，详见[本地安全说明](本地安全.md)。若提示「无法安全启动」，检查启动参数。AppImage 依赖可用的用户命名空间来启动沙箱，受限环境请尝试系统软件包或联系管理员。请勿关闭沙箱。可查阅 [AppImage 启动说明](https://docs.appimage.org/user-guide/troubleshooting/electron-sandboxing.html) 和 [Electron 的沙箱说明](https://www.electronjs.org/docs/latest/tutorial/sandbox)。

## 升级和卸载

升级前保存草稿，按需[保存加密快照](同步工作台.md)，退出所有 ConnBase 窗口。用上表同一命令安装更高版本 DEB 或 RPM。AppImage 直接换成新文件，重新设置执行权限，并在使用快捷方式时更新路径。

打开后核对连接、插件启停状态、收藏 SQL 与本地文件。工作台快照不包含本地数据库文件，请单独备份。更换电脑时使用「同步工作台」恢复选中的项目。不要复制另一台电脑的系统密钥环。

卸载 DEB 执行 `sudo apt remove connbase`，RPM 执行 `sudo dnf remove connbase`，AppImage 删除相应文件。卸载程序不会代为清除个人工作台或本地数据库。共用设备移交前请先在应用内清除凭据。

## 开发者复测

在公开工程装好依赖后，用普通用户和独立测试环境运行。下列脚本检查真实桌面程序。不要传入自己的工作台或生产凭据。

- 全新安装后运行 `pnpm verify:desktop /usr/bin/connbase`。AppImage 传入可执行的 `.AppImage` 路径。脚本使用临时工作台，逐一核对随包插件、离线面板、SQLite 读写和重启恢复。
- 同一账号覆盖升级时，先执行下方前两行。安装新版本，确保 `CONNBASE_TEST_EXE` 指向新程序，再执行最后一行。两次使用同一测试目录，开始前目录必须不存在。测试会保留该目录供核查，包含临时生成的测试数据。
- 在不允许普通用户创建用户命名空间的专用测试环境中，安装 `xvfb-run`、`xauth` 和 `xdotool`，执行 `sh scripts/linux/verify-sandbox.sh ./程序.AppImage`。验证沙箱不可用时弹窗退出，并且没有建立工作台、插件目录或本地桥接。不要为测试修改日常设备的安全策略。

```sh
export CONNBASE_TEST_EXE=/usr/bin/connbase
node scripts/verify-linux-upgrade.mjs before "$HOME/connbase-upgrade-test"
# 安装新版，确认终端命令和应用菜单仍能启动
node scripts/verify-linux-upgrade.mjs after "$HOME/connbase-upgrade-test"
```

### 跨系统往返

两端都指定各自的 `CONNBASE_TEST_EXE`，使用同一临时同步口令（`CONNBASE_TEST_SYNC_PASSWORD`，至少 24 个字符）和只有双方可访问的共享位置。用安全方式注入口令。不要将其写入命令历史、代码或共享目录。测试程序会自动操作文件选择与确认对话框。

1. 发起端设置 `CONNBASE_TEST_MYSQL_HOME` 指向本机 MySQL 8 程序目录。执行 `node scripts/verify-desktop-migration.mjs origin 共享位置/新目录`，让脚本创建目录和一次性数据库。测试默认走本机回环。另测 HTTPS 隧道时，可通过 `CONNBASE_TEST_HTTP_TUNNEL` 指定本机测试服务入口，`CONNBASE_TEST_OPENSSL` 指定 OpenSSL 程序。
2. 看到发送成功后，另一端在四分钟内执行 `node scripts/verify-desktop-migration.mjs relay 共享位置/新目录`。路径是该端看到的同一目录。等待两端都显示 `PASS migration`。
3. 检查口令错误、旧格式拒绝、清除凭据后重启、收藏 SQL 关联和发起端回传查询的结果。结束后清理本次专用共享目录，弃用临时口令。

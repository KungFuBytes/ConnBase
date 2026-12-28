# 参与 ConnBase

这个仓库维护桌面端、SDK 和配套文档。官方连接器、驱动和工具由独立的 [ConnBase-Plugins（GitHub）](https://github.com/KungFuBytes/ConnBase-Plugins) 或 [Gitee 镜像](https://gitee.com/chaolemen/connbase-plugins) 维护。请在对应仓库提交问题和合并请求。若同一问题已在另一处跟踪，请贴出链接，避免重复处理。

## 分支与发布

日常开发在 `dev` 进行。提交独立功能或修复时，从最新的 `dev` 创建分支，向 `dev` 提交合并请求。

`main` 是稳定分支。等 `dev` 自动检查通过，并完成本次改动涉及的集成测试与桌面验收后，再将 `dev` 合入 `main`。从 `main` 的发布提交打版本标签，确保 GitHub 和 Gitee 上的发布提交及标签一致。

两个平台的 `main` 均禁止直接推送。维护者只通过本仓库的 `dev → main` 合并请求更新稳定分支。

1. 将同一个提交推送到两边的 `dev`，等待 [Desktop and SDK](https://github.com/KungFuBytes/ConnBase/actions/workflows/desktop.yml) 的 `verify` 通过。
2. GitHub 要求合并请求的 `verify` 和 `dev-to-main` 都通过。后者核对来源仓库、分支和最新提交的推送测试。如果测试失败后重跑成功，请重跑对应的合并请求检查。
3. 在可信的本机环境中为当前进程设置具有该仓库检查项写入权限的 `GITEE_TOKEN`，运行 `node scripts/verify-dev.mjs --gitee`。命令核对两端 `dev` 的完整提交编号和 GitHub 测试结果，再向 Gitee 登记必过项 `dev-verify`。命令不会合并代码。不要将令牌写入项目文件、命令行参数或日志。
4. Gitee 按提交检查结果，合并前还要确认来源是本仓库的 `dev`。每次更新 `dev` 后需为新提交重新同步检查结果。禁止强制合并或跳过检查。

## 准备开发环境

按[安装说明](README.md#从源码安装)使用 `git clone --recurse-submodules` 克隆 GitHub 项目。若只使用 Gitee，可用以下命令指定插件镜像。该设置只作用于当前克隆，保留仓库中提交的子模块地址。

```sh
git clone https://gitee.com/chaolemen/connbase.git ConnBase
cd ConnBase
git config --local submodule.plugins.url https://gitee.com/chaolemen/connbase-plugins.git
git submodule update --init --recursive
pnpm install --frozen-lockfile
pnpm setup:plugins
```

拉取客户端新提交后，用 `git submodule update --init --recursive` 同步锁定的源码，再执行 `pnpm setup:plugins` 准备发行包。修改插件契约时，同时更新调用方、示例、文档和拒绝旧格式的测试。工作台文件读取失败时保留原始数据。

## 修改官方插件

1. 在独立插件仓库的 `dev` 分支开发。客户端的 `plugins/` 子模块通常处于分离头指针状态，建议另行克隆插件仓库。按[独立插件开发](docs/独立插件开发.md)安装发布版 SDK，更新插件版本、变更记录、文档和测试。共享驱动或面板变更时请覆盖所有受影响的插件。
2. 在插件仓库完成检查、实际安装和使用验证，测试稳定后通过合并请求进入 `main`。维护者从发布提交为每个变更的插件打独立标签，在 GitHub 和 Gitee 发布同版本的 CBP 与摘要。已发布的版本不可覆盖。
3. 需要随客户端分发时，向客户端 `dev` 单独提交 `plugins` 子模块指针和 [bundled-plugins.lock.json](bundled-plugins.lock.json) 中对应的版本及摘要。核对两个平台都能获取相同提交与插件包，再验证全新安装和升级。独立发布插件无需同步升级客户端。

## 提交前检查

```sh
pnpm typecheck
pnpm build
pnpm test
pnpm verify:sdk
git diff --cached --check
pnpm check:public
```

- `pnpm check:public` 检查 Git 暂存区的文件路径和部分敏感内容。先按文件暂存，再用 `git diff --cached` 人工复核。涉及密钥、账号或生产数据时，遵守[安全说明](SECURITY.md)。
- 改动共享设计系统时运行 `pnpm design:verify`。修改交互时检查明暗主题、键盘焦点、小窗口和长文本。
- 数据库集成测试使用隔离实例。没有安装对应服务程序时，部分测试会跳过。不要将测试指向已有业务库。
- 自行构建的驱动包和签名密钥只保留在本机。不要上传依赖目录、安装程序或第三方驱动。

## 提交问题和补丁

报告问题请说明系统、Node.js 和 pnpm 版本、复现步骤、预期与实际结果。优先使用最小示例和模拟数据。提交补丁时说明解决的问题、改动范围、已执行的验证以及跳过的检查。

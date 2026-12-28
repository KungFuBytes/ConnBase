# 参与 ConnBase

这个仓库维护桌面端、插件、SDK 和配套文档。可在任一托管平台提交问题和合并请求。若同一问题已在另一处跟踪，请贴出链接，避免重复处理。

## 分支与发布

日常开发在 `dev` 进行。提交独立功能或修复时，从最新的 `dev` 创建分支，向 `dev` 提交合并请求。

`main` 是稳定分支。等 `dev` 自动检查通过，并完成本次改动涉及的集成测试与桌面验收后，再将 `dev` 合入 `main`。从 `main` 的发布提交打版本标签，确保 GitHub 和 Gitee 上的发布提交及标签一致。

两个平台的 `main` 均禁止直接推送。维护者只通过本仓库的 `dev → main` 合并请求更新稳定分支。

1. 将同一个提交推送到两边的 `dev`，等待 [Desktop and SDK](https://github.com/KungFuBytes/ConnBase/actions/workflows/desktop.yml) 的 `verify` 通过。
2. GitHub 要求合并请求的 `verify` 和 `dev-to-main` 都通过。后者核对来源仓库、分支和最新提交的推送测试。如果测试失败后重跑成功，请重跑对应的合并请求检查。
3. 在可信的本机环境中为当前进程设置具有该仓库检查项写入权限的 `GITEE_TOKEN`，运行 `node scripts/verify-dev.mjs --gitee`。命令核对两端 `dev` 的完整提交编号和 GitHub 测试结果，再向 Gitee 登记必过项 `dev-verify`。命令不会合并代码。不要将令牌写入项目文件、命令行参数或日志。
4. Gitee 按提交检查结果，合并前还要确认来源是本仓库的 `dev`。每次更新 `dev` 后需为新提交重新同步检查结果。禁止强制合并或跳过检查。

## 准备开发环境

先按 [安装说明](README.md#从源码安装) 安装依赖并执行 `pnpm setup:drivers`。在新分支中修改代码，保持每次改动聚焦一个问题。修改插件契约时，同时更新调用方、示例、文档和拒绝旧格式的测试。工作台文件读取失败时保留原始数据。

## 提交前检查

```sh
pnpm typecheck
pnpm build
pnpm test
pnpm test:connectors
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

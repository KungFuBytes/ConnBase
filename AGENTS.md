# ConnBase 项目约定

正式上线前禁止向下兼容。桌面端、CLI、SDK 和插件只支持当前契约。

- 修改契约时直接删除被替代的代码和入口，同步更新调用方、测试、示例和文档。
- 禁止为历史版本保留别名、双读双写、旧格式转换或降级回退。遇到不支持的输入应明确报错。
- 读取失败时保留原始文件和数据，不得静默清空或覆盖。新建空配置仅适用于首次初始化。
- 验收覆盖现行格式可用、废弃格式被拒绝。插件自身的版本号与插件契约版本分开判断。

## 分支与发布

- 官方插件源代码在 [ConnBase-Plugins](https://github.com/KungFuBytes/ConnBase-Plugins) 的 `dev` 分支维护。桌面端通过 `plugins` 子模块固定集成测试源码，用 `bundled-plugins.lock.json` 固定发行包。更新时一并检查来源、签名、摘要、第三方许可及实际安装。桌面端构建不使用驱动签名私钥。

- 日常开发、修复和文档更新都在 `dev` 分支进行。动手前确认当前仓库与分支，禁止直接在 `main` 上开发或提交。
- 在 `dev` 上完成自动化检查和本次改动涉及的集成测试、实际使用验收。发现问题先在 `dev` 修复并复测，确认稳定后再将 `dev` 合入 `main`。
- 两个平台的 `main` 只通过本仓库的 `dev → main` 合并请求更新，禁止直推或绕过门禁。按[贡献指南](CONTRIBUTING.md#分支与发布)核对 GitHub 的 `verify`、`dev-to-main`，在可信本机运行 `node scripts/verify-dev.mjs --gitee` 同步同一提交的 `dev-verify`。新提交需重新验证。
- `main` 是稳定分支。从 `main` 的发布提交打版本标签并构建发布包，确保 GitHub 和 Gitee 上的分支、发布提交和标签一致。

## UI 开发

- 桌面端和插件面板遵循 [ConnBase Design System](docs/ConnBase-Design-System.md)。共用 `design-system/connbase.css` 中的语义变量和控件样式。桌面表单和弹窗优先复用 `src/renderer/design-system`。
- 桌面界面优先显示真实数据和常用操作，空状态只说明下一步。避免宣传文案、装饰性渐变、重复入口和大卡片堆叠。
- 共用样式改动后执行 `pnpm design:verify` 重新生成并验证离线手册。同时检查明暗主题、键盘焦点、长文本和小窗口。自定义插件面板切换主题时保留输入与结果。

沟通时默认先说结论并保持简洁。

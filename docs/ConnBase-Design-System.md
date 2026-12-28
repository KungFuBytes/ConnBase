# ConnBase Design System

[打开离线组件手册](./ConnBase-Design-System.html) · [共享样式](../design-system/connbase.css) · [React 控件](../src/renderer/design-system/index.ts) · [插件面板契约](./PLUGIN_API_1_3.md#自定义界面)

## 使用范围

桌面端和插件面板共用一份主题变量和 HTML 控件样式。React 控件在桌面端补充表单关联、键盘操作和模态框行为。自定义插件只依赖宿主提供的 CSS 和已声明的插件权限。

| 层次 | 维护位置 | 使用规则 |
|---|---|---|
| 颜色、字体、间距、圆角、图标尺寸、阴影 | `design-system/connbase.css` | 用 `--cb-*` 变量。新增颜色同时定义浅色和深色取值 |
| 通用 HTML 控件 | 同一文件的 `cbui-*` 类 | 桌面端与插件面板共享按钮、输入、反馈、标签、表格、树节点等样式 |
| React 行为 | `src/renderer/design-system/` | 从目录统一引入，避免业务表单重新实现焦点管理和错误提示 |
| 专业视图 | `src/renderer/components/common/CodeEditor.tsx`、`components/tools/BinlogTab.tsx` | SQL 和 JSON 编辑器使用主题变量。Binlog 表格复用表格样式，保留业务的定位、选择和分页 |
| 插件面板 | `src/main/plugins/panelPreload.ts`、`plugins/tools/shared/panel.html` | 宿主注入样式和主题，插件自行处理业务交互。面板不直接访问 Electron、Node 或宿主状态 |

示例数据只在离线手册里。桌面程序不加载手册，也不预装示例连接。Windows 打包版会为新配置安装随附插件。

## 视觉与布局

- 默认只显示识别对象、作出选择和完成操作所需的信息。用简短字段名，避免中英文重复、标题下的解释小字和对按钮功能的复述。
- 插件编号和版本放在详情或悬停提示里。只有一个可选项时直接显示选中结果。必填条件、生产环境标记、权限、风险和错误修复方法在相关操作处可见。

- 窗口栏用石墨色，主操作用蓝色。工作区用留白、分隔线和字重区分层级，连接和插件用紧凑列表。标题写明对象，提示写明下一步，避免口号、装饰性渐变和重复入口。
- 顶部工作空间依次为工作台、工具箱、扩展中心、ConnBase AI、历史。工作台左栏放资源与连接，底部保留状态栏。扩展中心将连接器和工具并排切换。
- 页面标题 24 px，弹窗或分区标题 15～18 px，桌面正文 13 px，辅助信息及表格 12 px。代码、地址和标识符使用 `--cb-mono`，数值列右对齐。
- 间距按 4 px 递增。常规控件高 32 px，密集区域用 28 px。图标默认 16 px，图标按钮要有可访问名称。通用小、中、大圆角为 4、6、9 px。
- 主操作背景用 `--cb-primary`，文字用 `--cb-on-primary`。强调文字用 `--cb-accent`。信息、成功、警告、错误分别用 `info`、`success`、`warning`、`danger`，同时提供文字或图标。品牌标识、数据库图标和语法高亮可保留专色。
- 页面只滚动内容区。表头与操作区应保持可用。宽表格在自身容器内横向滚动，长主机名、错误和插件名称不得遮挡操作。侧栏和辅助区可折叠。

## 交互

首次打开时收起空侧栏。未安装连接器时显示本地导入入口。已有连接时优先显示连接列表。侧栏分隔线支持拖动和方向键调整宽度，双击恢复默认宽度。

`Ctrl+K` 打开快速跳转，输入名称查找操作、连接、已加载的表和已打开的标签页。上下键移动选择，回车打开，Esc 退出并恢复焦点。

同一操作区保留一个主操作。保存、执行、删除要区分动词和影响范围。请求进行中阻止重复提交，耗时操作显示进度或取消入口。退出弹窗应将焦点还给触发控件，Esc 只关闭最上层。错误留在出错字段或当前弹窗，保留已填写内容。数据请求应覆盖加载、空结果、失败重试和成功状态。

```tsx
import { Button, Field, Input } from '@renderer/design-system';

<Field label="主机地址" error={error}>
  <Input value={host} onChange={e => setHost(e.target.value)} mono />
</Field>
<Button variant="primary" busy={saving} onClick={save}>保存</Button>
```

共享控件还包括 `Select`、`Textarea`、`Alert`、`Dialog`、`DialogBody`、`DialogFooter`。一个 Field 关联一个输入控件。提交表单时明确使用 `type="submit"`，其余按钮默认只触发自身事件。

## 插件作者

运行 `node cli.cjs init panel --panel` 生成示例。在面板里使用 `cbui-panel` 及控件类。宿主设置根元素 `data-cb-theme`，只传递 `light` 或 `dark`。主题切换不重载面板，也不改变权限、输入、结果或任务状态。自绘图表可监听该属性，按需重绘。

```html
<body class="cbui-panel cbui-stack">
  <label class="cbui-label" for="query">SQL</label>
  <textarea id="query" class="cbui-input cbui-code"></textarea>
  <div class="cbui-row">
    <button class="cbui-button" data-variant="primary">格式化</button>
  </div>
</body>
```

完整消息处理见 [SDK 面板示例](../examples/sdk/word-panel/panel.html)。宿主提供样式，插件仍可按业务需要绘制独立界面。自定义 CSS 的固定色值不会自动转换成主题色。插件包更新后需要重新打包安装才能采用新模板。

## 验收

| 检查 | 本地命令 |
|---|---|
| 重新生成单文件手册，检查文字对比度、键盘、弹窗、主题切换、320～1360 px 手册布局 | `pnpm design:verify` |
| 桌面类型、测试和构建 | `pnpm typecheck`、`pnpm test`、`pnpm build` |
| SDK 示例、安装与重启、沙箱主题和隔离 | `pnpm verify:sdk`、`node scripts/verify-plugins.mjs`、`node scripts/verify-extensions-ui.mjs` |
| AI 和连接工作流 | `node scripts/verify-ai-binlog.mjs`、`node scripts/verify-connection-ui.mjs`，后者需本机隔离 MySQL 测试环境 |

改动共享 CSS 后同时重建桌面主进程的面板预加载脚本、渲染器和手册。检查实际浅色与深色界面，再提交生成的手册。

# ConnBase 桌面图标

内置 ImageGen 生成透明底原稿 `ConnBase.png`，1254 × 1254。保留了工作台六边形 C 的几何关系和中央菱形。

执行 `pnpm build:icon` 从原稿生成 Windows 多尺寸图标 `ConnBase.ico` 和桌面窗口图标 `public/connbase.png`。Windows 包使用 electron-builder 的 win.icon 设置，打包时务必保留可执行资源编辑。需要未签名的内部构建时使用 `signExecutable: false`。

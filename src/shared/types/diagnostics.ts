export const diagnosticLabels = {
  main: {
    uncaught_exception: '主进程未捕获异常',
    unhandled_rejection: '主进程异步异常',
    child_process_gone: '子进程异常退出',
  },
  renderer: {
    script_error: '页面脚本异常',
    unhandled_rejection: '页面异步异常',
    render_process_gone: '页面进程异常退出',
    render_error: '页面渲染异常',
  },
  plugin: {
    execution_failed: '插件执行失败',
    panel_failed: '面板加载或运行异常',
    panel_crashed: '面板异常退出',
    driver_failed: '驱动加载或初始化异常',
    protocol_failed: '协议处理失败',
  },
} as const;

export type PluginCode = keyof typeof diagnosticLabels.plugin;
export type RendererCode = keyof typeof diagnosticLabels.renderer;
export type DiagnosticEvent =
  | { source: 'main'; code: keyof typeof diagnosticLabels.main }
  | { source: 'renderer'; code: RendererCode }
  | { source: 'plugin'; code: PluginCode; pluginId: string; pluginVersion: string };

export interface DiagnosticState {
  enabled: boolean;
  destination: string;
  pending: number;
  recent: { at: number; label: string; plugin: string }[];
  error?: string;
  blocked?: boolean;
}

export interface DiagnosticApi {
  state(): Promise<DiagnosticState>;
  configure(enabled: boolean): Promise<DiagnosticState>;
  retry(): Promise<DiagnosticState>;
  renderer(code: RendererCode): void;
  subscribe(listener: (state: DiagnosticState) => void): () => void;
}

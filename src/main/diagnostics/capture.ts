import type { PluginCode } from '../../shared/types/diagnostics';

type PluginReporter = (code: PluginCode, tool: { id: string; version: string }) => void;
let reporter: PluginReporter | undefined;

export function setPluginReporter(listener?: PluginReporter) {
  reporter = listener;
}

/** Keep the exception, stack, plugin manifest and user input out of the diagnostics API. */
export const reportPluginFailure: PluginReporter = (code, tool) => {
  try { reporter?.(code, { id: tool.id, version: tool.version }); }
  catch { /* A diagnostics failure must not affect plugin execution. */ }
};

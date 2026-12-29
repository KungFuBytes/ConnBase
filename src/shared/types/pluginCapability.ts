/** Host-generated discovery response. Plugins do not implement a transport. */
export interface PluginCapabilityInfo {
  id: string;
  name: string;
  version: string;
  minAppVersion: string;
  description: string;
  kind: 'text' | 'mysql-binlog' | 'action';
  action?: string;
  /** Public session selector for a single action, channel and approved set of roles. */
  target?: string;
  inputSchema: Record<string, unknown>;
}

/** Host-generated discovery response. Plugins do not implement a transport. */
export interface PluginCapabilityInfo {
  id: string;
  name: string;
  version: string;
  minAppVersion: string;
  description: string;
  kind: 'text' | 'mysql-binlog' | 'action';
  action?: string;
  inputSchema: Record<string, unknown>;
}

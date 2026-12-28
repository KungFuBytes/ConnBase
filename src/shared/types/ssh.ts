export interface SftpEntry {
  name: string;
  fullPath: string;
  isDirectory: boolean;
  isSymlink: boolean;
  size: number;
  modifiedAt: string;
  permissions: string;
  permissionsOctal: string;
  uid?: number;
  gid?: number;
}

export interface SftpListResponse {
  path: string;
  entries: SftpEntry[];
}

export interface SftpTransferProgress {
  transferId: string;
  direction: 'upload' | 'download';
  fileName: string;
  transferredBytes: number;
  totalBytes: number;
  percent: number;
  done?: boolean;
  error?: string;
}

export interface ServerSystemInfo {
  hostname: string;
  os: string;
  kernel: string;
  uptime: string;
  cpuModel?: string;
  cpuCores?: number;
  loadAvg?: string;
  memTotalMb?: number;
  memUsedMb?: number;
  diskSummary?: string;
}

export interface SshShellDataEvent {
  sessionId: string;
  data: string;
}

export interface SshShellClosedEvent {
  sessionId: string;
  reason?: string;
}

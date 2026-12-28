export type UpdateChannel = 'stable' | 'beta';
export type PackageVariant = 'setup' | 'portable' | 'dmg' | 'deb' | 'rpm' | 'AppImage';
export type UpdateTarget = {
  platform: 'win32' | 'darwin' | 'linux';
  arch: 'x64' | 'arm64';
  variant: PackageVariant;
};
export interface UpdatePreferences {
  channel: UpdateChannel;
  checkAtStartup: boolean;
  autoDownload: boolean;
  report: boolean;
}
export interface DesktopRelease extends UpdateTarget {
  version: string;
  channel: UpdateChannel;
  policy: 'normal' | 'recommended' | 'required';
  notes: string;
  size: number;
  sha256: string;
  urls: string[];
}
export interface UpdateState {
  version: string;
  target?: UpdateTarget;
  preferences: UpdatePreferences;
  source: string;
  reporting: boolean;
  installable: boolean;
  phase: 'idle' | 'checking' | 'available' | 'current' | 'downloading' | 'ready' | 'installing';
  release?: Pick<DesktopRelease, 'version' | 'notes' | 'policy' | 'size'>;
  received: number;
  error?: string;
  preferencesError?: string;
}
export interface UpdateApi {
  state(): Promise<UpdateState>;
  configure(value: UpdatePreferences): Promise<void>;
  check(): Promise<void>;
  download(): Promise<void>;
  cancel(): Promise<void>;
  install(): Promise<void>;
  subscribe(listener: (state: UpdateState) => void): () => void;
}

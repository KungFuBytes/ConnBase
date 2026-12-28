export const LOCK_MINUTES = [0, 5, 15, 30, 60] as const;

export interface SecurityStatus {
  locked: boolean;
  enabled: boolean;
  idleMinutes: number;
  confirmProduction: boolean;
  backend: string;
}

export interface SecurityApi {
  status(): Promise<SecurityStatus>;
  unlock(password: string): Promise<SecurityStatus>;
  configure(currentPassword: string, newPassword: string | null, idleMinutes: number,
    confirmProduction: boolean): Promise<SecurityStatus>;
  lock(): Promise<void>;
  clearCredentials(password: string): Promise<void>;
}

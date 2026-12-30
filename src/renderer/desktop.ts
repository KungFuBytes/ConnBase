declare global {
  interface Window {
    connbaseDesktop?: { readonly data: boolean; readonly manage: () => Promise<boolean> };
  }
}
export const desktop = typeof window === 'undefined' ? undefined : window.connbaseDesktop;
export const dataAvailable = desktop?.data ?? true;

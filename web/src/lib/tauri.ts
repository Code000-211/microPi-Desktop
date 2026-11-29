import type { DaemonConnection } from './api';

interface TauriInternals {
  invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

function getTauri(): TauriInternals | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { __TAURI_INTERNALS__?: TauriInternals };
  return w.__TAURI_INTERNALS__ ?? null;
}

export function isTauriDesktop(): boolean {
  return getTauri() !== null;
}

export async function tauriGetDaemonEndpoint(): Promise<DaemonConnection | null> {
  const t = getTauri();
  if (!t) return null;
  return t.invoke<DaemonConnection>('get_daemon_endpoint');
}

export async function tauriConnectLocal(): Promise<DaemonConnection> {
  const t = getTauri();
  if (!t) throw new Error('Nicht in upi-desktop (Tauri)');
  return t.invoke<DaemonConnection>('connect_local');
}

export async function tauriConnectSSH(alias: string): Promise<DaemonConnection> {
  const t = getTauri();
  if (!t) throw new Error('SSH-Auto-Tunnel erfordert upi-desktop (Tauri)');
  return t.invoke<DaemonConnection>('connect_ssh', { alias });
}

export async function tauriNotify(title: string, body: string): Promise<boolean> {
  const t = getTauri();
  if (!t) return false;
  try {
    await t.invoke<void>('send_notification', { title, body });
    return true;
  } catch {
    return false;
  }
}

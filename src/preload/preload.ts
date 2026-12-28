import { contextBridge, ipcRenderer } from 'electron';
import { createDesktopApi } from '../shared/ipc/desktop-api.js';
import { IpcEvents } from '../shared/ipc/index.js';

const ALLOWED_EVENTS = new Set<string>(Object.values(IpcEvents));

function invoke<T>(channel: string, payload?: unknown): Promise<T> {
  return ipcRenderer.invoke(channel, payload ?? {}).then((res) => {
    const r = res as { ok: boolean; value?: T; error?: unknown };
    if (r && typeof r === 'object' && 'ok' in r) {
      if (r.ok) return r.value as T;
      throw r.error;
    }
    return res as T;
  });
}

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  if (!ALLOWED_EVENTS.has(channel)) {
    throw new Error(`Event channel not allowed: ${channel}`);
  }
  const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => cb(payload as T);
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

contextBridge.exposeInMainWorld('mongog', createDesktopApi(invoke, subscribe));

/** Entry of the Tauri app: gives the renderer its API over Tauri's IPC. */
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { createDesktopApi } from '../shared/ipc/desktop-api.js';
import type { IpcResult } from '../shared/ipc/index.js';

const api = createDesktopApi(
  async <T,>(channel: string, payload?: unknown): Promise<T> => {
    const result = await invoke<IpcResult<T>>('ipc', { channel, payload: payload ?? {} });
    if (result.ok) return result.value;
    throw result.error;
  },
  <T,>(channel: string, cb: (payload: T) => void) => {
    const listening = listen<T>(channel, (event) => cb(event.payload));
    return () => { void listening.then((stop) => stop()); };
  },
);
api.system.confirm = (message) => invoke<boolean>('confirm', { message });
window.mongog = api;
// Webviews block windows opened without a click, such as after a question.
window.open = (url) => {
  void invoke('open_link', { url: String(url) });
  return null;
};

void import('../renderer/main.js');

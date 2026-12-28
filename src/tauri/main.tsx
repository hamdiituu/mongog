/** Entry of the Tauri app: gives the renderer its API over Tauri's IPC. */
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { createDesktopApi } from '../shared/ipc/desktop-api.js';
import type { IpcResult } from '../shared/ipc/index.js';

let lastRequest: Promise<unknown> = Promise.resolve();
const api = createDesktopApi(
  async <T,>(channel: string, payload?: unknown): Promise<T> => {
    const request = invoke<IpcResult<T>>('ipc', { channel, payload: payload ?? {} });
    lastRequest = request;
    const result = await request;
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
// WebKit, the webview of macOS and Linux, has no idle callbacks.
window.requestIdleCallback ??= (callback) =>
  window.setTimeout(() => callback({ didTimeout: false, timeRemaining: () => 0 }), 200);
window.cancelIdleCallback ??= (handle) => window.clearTimeout(handle);
// Webviews block windows opened without a click, such as after a question.
window.open = (url) => {
  void invoke('open_link', { url: String(url) });
  return null;
};

// A Tauri window closes without unloading its page, where the renderer saves.
void listen('window:closing', async () => {
  window.dispatchEvent(new Event('beforeunload'));
  await lastRequest.catch(() => undefined);
  await invoke('close_window');
});

// The window stays hidden until the interface has its theme, so that it never
// opens white. A hidden page gets no animation frames, hence the timer.
void import('../renderer/main.js').then(async () => {
  const { useSettingsStore } = await import('../renderer/stores/settings.js');
  const show = () => window.setTimeout(() => void invoke('show_window'), 0);
  if (useSettingsStore.getState().loaded) return show();
  const stop = useSettingsStore.subscribe(({ loaded }) => {
    if (!loaded) return;
    stop();
    show();
  });
});

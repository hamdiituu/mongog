/**
 * Runs the interface of the Tauri app in Chromium against the Rust backend
 * (`src-tauri/examples/desktop-ipc.rs`), as Playwright cannot drive the system
 * webview. It stands in for Tauri's bridge and for the Electron modules that
 * the specs use, so both apps are held to the same specs.
 */
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { chromium, type ElectronApplication, type Page } from '@playwright/test';

export const usesTauri = process.env.MONGOG_E2E_TARGET === 'tauri';

const FRONTEND = resolve('src-tauri/gen/frontend');
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.ttf': 'font/ttf', '.json': 'application/json',
};

/** The bundled page with the content security policy of the app. */
async function serveFrontend() {
  const config = JSON.parse(await readFile('src-tauri/tauri.conf.json', 'utf8'));
  const server = createServer(async (request, response) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    const file = join(FRONTEND, path === '/' ? 'index.html' : path);
    const body = await readFile(file).catch(() => null);
    response.writeHead(body ? 200 : 404, {
      'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
      'content-security-policy': config.app.security.csp,
    });
    response.end(body);
  });
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, server };
}

/** Runs in the page before its scripts. */
function installBridge(): void {
  type Handler = (event: unknown) => void;
  const page = window as unknown as Record<string, unknown> & {
    backendCall(channel: string, payload: unknown): Promise<unknown>;
    closeWindow(): Promise<void>;
  };
  const callbacks = new Map<number, Handler>();
  const listeners = new Map<number, { event: string; handler: number }>();
  let next = 1;
  page.deliverEvent = (event: string, payload: unknown) => {
    for (const [id, listener] of listeners) {
      if (listener.event === event) callbacks.get(listener.handler)?.({ event, id, payload });
    }
  };
  page.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: (_event: string, id: number) => listeners.delete(id) };
  page.__TAURI_INTERNALS__ = {
    transformCallback(handler: Handler) {
      callbacks.set(next, handler);
      return next++;
    },
    async invoke(command: string, args: Record<string, unknown>) {
      switch (command) {
        case 'ipc': return page.backendCall(args.channel as string, args.payload);
        case 'close_window': return page.closeWindow();
        case 'show_window': return undefined;
        case 'confirm': return window.confirm(args.message as string);
        case 'plugin:event|listen':
          listeners.set(next, { event: args.event as string, handler: args.handler as number });
          return next++;
        case 'plugin:event|unlisten': return undefined;
        default: throw new Error(`Unexpected Tauri command: ${command}`);
      }
    },
  };
}

export async function launchTauri(env: Record<string, string>): Promise<{ application: ElectronApplication; page: Page }> {
  const executable = process.env.MONGOG_DESKTOP_IPC;
  if (!executable) throw new Error('Set MONGOG_DESKTOP_IPC to the built desktop-ipc example.');
  const backend = spawn(executable, {
    env: { ...process.env, MONGOG_UPDATE_FEED_URL: 'http://127.0.0.1:1/update', ...env },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const exited = new Promise<void>((done) => { backend.once('exit', () => done()); });
  const send = (message: unknown) => { backend.stdin.write(`${JSON.stringify(message)}\n`); };
  const pending = new Map<number, (result: unknown) => void>();
  let requests = 0;

  const { url, server } = await serveFrontend();
  const browser = await chromium.launch({ executablePath: process.env.MONGOG_E2E_CHROMIUM });
  const context = await browser.newContext({
    viewport: { width: 1000, height: 700 },
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await context.newPage();
  const pageWindow = {
    setSize: (width: number, height: number) => page.setViewportSize({ width, height }),
    getBounds: () => ({ x: 0, y: 0, ...page.viewportSize()! }),
    setBounds: ({ width, height }: { width: number; height: number }) => {
      // As in Electron, nobody waits for it, even if the page closes meanwhile.
      page.setViewportSize({ width, height }).catch(() => undefined);
    },
    webContents: { getZoomFactor: () => 1 },
  };
  const modules = {
    // Specs replace these functions to answer the file dialogs.
    dialog: {
      showOpenDialog: async (_options: unknown): Promise<{ filePaths: string[] }> => ({ filePaths: [] }),
      showSaveDialog: async (_options: unknown): Promise<{ filePath?: string }> => ({}),
    },
    clipboard: {
      readText: () => page.evaluate(() => navigator.clipboard.readText()),
      writeText: (text: string) => page.evaluate((value) => navigator.clipboard.writeText(value), text),
    },
    BrowserWindow: { getAllWindows: () => [pageWindow] },
  };
  createInterface({ input: backend.stdout }).on('line', async (line) => {
    const message = JSON.parse(line);
    if (message.event) {
      const deliver = ({ event, payload }: { event: string; payload: unknown }) =>
        (window as unknown as { deliverEvent?(event: string, payload: unknown): void }).deliverEvent?.(event, payload);
      await page.evaluate(deliver, message).catch(() => undefined);
    } else if (message.kind === 'showOpenDialog') {
      send({ dialog: message.dialog, paths: (await modules.dialog.showOpenDialog(message.options)).filePaths });
    } else if (message.kind === 'showSaveDialog') {
      const { filePath } = await modules.dialog.showSaveDialog(message.options);
      send({ dialog: message.dialog, paths: filePath ? [filePath] : [] });
    } else {
      pending.get(message.id)?.(message.result);
      pending.delete(message.id);
    }
  });
  await page.exposeFunction('backendCall', (channel: string, payload: unknown) => new Promise((done) => {
    const id = requests++;
    pending.set(id, done);
    send({ id, channel, payload });
  }));
  const closed = new Promise<void>((done) => { void page.exposeFunction('closeWindow', () => done()); });
  await page.addInitScript(installBridge);
  await page.goto(url);

  const application = {
    evaluate: async (run: (electron: typeof modules, argument: unknown) => unknown, argument?: unknown) =>
      run(modules, argument),
    close: async () => {
      const ask = () => (window as unknown as { deliverEvent(event: string, payload: null): void })
        .deliverEvent('window:closing', null);
      await Promise.race([page.evaluate(ask).then(() => closed), new Promise((done) => { setTimeout(done, 5_000); })])
        .catch(() => undefined);
      await browser.close();
      server.close();
      backend.stdin.end();
      await exited;
    },
  };
  return { application: application as unknown as ElectronApplication, page };
}

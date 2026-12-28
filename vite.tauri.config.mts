import { mergeConfig } from 'vite';
import renderer from './vite.renderer.config.mjs';

/** The renderer as `src-tauri/tauri.conf.json` loads it. */
export default mergeConfig(renderer, {
  plugins: [{
    name: 'tauri-entry',
    transformIndexHtml: {
      order: 'pre',
      handler: (html: string) => html
        // The app sends its own policy; the one for development would block Tauri's IPC.
        .replace(/<!-- Dev-friendly CSP[\s\S]*?-->\s*<meta\s+http-equiv="Content-Security-Policy"[\s\S]*?\/>/u, '')
        .replace('/src/renderer/main.tsx', '/src/tauri/main.tsx'),
    },
  }],
  server: { port: 5199, strictPort: true, watch: { ignored: ['**/src-tauri/**'] } },
  // WebKit of macOS 12, the oldest supported version.
  build: { target: 'safari15', outDir: 'src-tauri/gen/frontend', emptyOutDir: true },
});

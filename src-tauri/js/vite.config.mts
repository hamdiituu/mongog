import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import { ipcJsonSchemas } from './ipc-schemas.js';

const here = (path: string) => resolve(import.meta.dirname, path);

/** Builds what the backend embeds with `include_str!`: the script host and the IPC schemas. */
export default defineConfig({
  root: here('.'),
  publicDir: false,
  define: { 'process.env.NODE_ENV': '"production"', __filename: '"script-host.js"', __dirname: '"/"' },
  resolve: {
    alias: [
      { find: /^mongodb$/u, replacement: here('mongodb/index.ts') },
      { find: 'node:vm', replacement: here('node-vm.ts') },
      { find: /^node:(crypto|perf_hooks)$/u, replacement: here('node-misc.ts') },
    ],
  },
  plugins: [{
    name: 'ipc-schemas',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'ipc-schemas.json', source: JSON.stringify(ipcJsonSchemas()) });
    },
  }],
  build: {
    outDir: here('../gen/script-host'),
    emptyOutDir: true,
    target: 'es2023',
    minify: 'esbuild',
    lib: { entry: here('entry.ts'), formats: ['iife'], name: 'mongogScriptHost', fileName: () => 'script-host.js' },
  },
});

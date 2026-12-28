import { resolve } from 'node:path';
import { defineConfig } from 'vite';

const here = (path: string) => resolve(import.meta.dirname, path);

/** Bundles the script host that `script/host.rs` embeds with `include_str!`. */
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
  build: {
    outDir: here('../gen/script-host'),
    emptyOutDir: true,
    target: 'es2023',
    minify: 'esbuild',
    lib: { entry: here('entry.ts'), formats: ['iife'], name: 'mongogScriptHost', fileName: () => 'script-host.js' },
  },
});

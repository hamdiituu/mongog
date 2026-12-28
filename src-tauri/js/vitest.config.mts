import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

/**
 * Runs the existing integration tests with the `mongodb` package replaced by
 * this folder's driver, so both engines are held to the same expectations.
 * Needs MONGOG_DRIVER_OPS (path of the built `driver-ops` example).
 */
export default defineConfig({
  resolve: { alias: [{ find: /^mongodb$/u, replacement: resolve(import.meta.dirname, 'mongodb/index.ts') }] },
  test: {
    name: 'script-driver',
    environment: 'node',
    include: ['tests/integration/**/*.test.ts', 'src-tauri/js/*.test.ts'],
    // Passes an AbortSignal to the driver, which scripts have no way to create.
    exclude: ['tests/integration/collections/paging-criteria.test.ts'],
    setupFiles: [resolve(import.meta.dirname, 'test-native.ts')],
    globalSetup: ['tests/integration/fixtures/global-setup.ts'],
    testTimeout: 180_000,
    hookTimeout: 240_000,
    pool: 'forks',
    maxWorkers: 2,
  },
});

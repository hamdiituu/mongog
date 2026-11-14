/**
 * Lazy Monaco entry point. Monaco and its language services are several MB of
 * JavaScript; importing them here keeps them out of the startup chunk so the
 * shell paints first. Every caller shares one boot.
 */
import type * as Monaco from 'monaco-editor';

let bootPromise: Promise<typeof Monaco> | null = null;

export function bootMonaco(): Promise<typeof Monaco> {
  bootPromise ??= import('./setup.js')
    .then((setup) => setup.initializeMonaco())
    .catch((error: unknown) => {
      bootPromise = null;
      throw error;
    });
  return bootPromise;
}

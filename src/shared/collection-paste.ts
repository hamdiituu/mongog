import { byteLength } from './ejson/index.js';

export const MAX_PASTE_DOCUMENTS = 500;
export const MAX_PASTE_BYTES = 8 * 1024 * 1024;
export const PASTE_LIMIT_MESSAGE = 'Paste up to 500 documents. Clipboard text and canonical EJSON must each fit within 8 MiB.';

export function pasteExceedsLimit(sources: string[]): boolean {
  return sources.length > MAX_PASTE_DOCUMENTS ||
    sources.reduce((total, source) => total + byteLength(source), 0) > MAX_PASTE_BYTES;
}

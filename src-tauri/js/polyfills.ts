/**
 * Web/Node globals the bundled engine and its dependencies expect. V8 itself
 * provides only ECMAScript. Must be the first import of `entry.ts`.
 */
import { clearTimer, native, setRepeatingTimer, setTimer } from './native.js';

class HostTextEncoder {
  readonly encoding = 'utf-8';
  encode(text = ''): Uint8Array { return native.utf8Encode(String(text)); }
}

class HostTextDecoder {
  readonly encoding = 'utf-8';
  readonly fatal: boolean;
  constructor(_label = 'utf-8', options: { fatal?: boolean } = {}) { this.fatal = options.fatal === true; }
  decode(bytes: Uint8Array = new Uint8Array()): string { return native.utf8Decode(bytes, this.fatal); }
}

type Listener = (event: { type: string }) => void;

class HostAbortSignal {
  aborted = false;
  reason: unknown = undefined;
  private readonly listeners = new Set<Listener>();
  addEventListener(_type: string, listener: Listener): void { this.listeners.add(listener); }
  removeEventListener(_type: string, listener: Listener): void { this.listeners.delete(listener); }
  throwIfAborted(): void { if (this.aborted) throw this.reason; }
  /** Called by the owning controller only. */
  trigger(reason: unknown): void {
    if (this.aborted) return;
    this.aborted = true;
    this.reason = reason;
    for (const listener of [...this.listeners]) listener({ type: 'abort' });
  }
}

class HostAbortController {
  readonly signal = new HostAbortSignal();
  abort(reason: unknown = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })): void {
    this.signal.trigger(reason);
  }
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function btoa(binary: string): string {
  let out = '';
  for (let i = 0; i < binary.length; i += 3) {
    const [a, b, c] = [binary.charCodeAt(i), binary.charCodeAt(i + 1), binary.charCodeAt(i + 2)];
    if (a > 255 || b! > 255 || c! > 255) throw new Error('The string contains characters outside of Latin1.');
    const bits = (a << 16) | ((b || 0) << 8) | (c || 0);
    out += BASE64[bits >> 18]! + BASE64[(bits >> 12) & 63]!
      + (i + 1 < binary.length ? BASE64[(bits >> 6) & 63]! : '=')
      + (i + 2 < binary.length ? BASE64[bits & 63]! : '=');
  }
  return out;
}

function atob(encoded: string): string {
  const text = String(encoded).replace(/[\t\n\f\r ]+/gu, '').replace(/={1,2}$/u, '');
  if (text.length % 4 === 1 || /[^A-Za-z0-9+/]/u.test(text)) throw new Error('The string is not correctly encoded.');
  let out = '';
  let bits = 0;
  let count = 0;
  for (const character of text) {
    bits = (bits << 6) | BASE64.indexOf(character);
    count += 6;
    if (count >= 8) {
      count -= 8;
      out += String.fromCharCode((bits >> count) & 255);
    }
  }
  return out;
}

const silent = (): void => undefined;

Object.assign(globalThis, {
  TextEncoder: HostTextEncoder,
  TextDecoder: HostTextDecoder,
  AbortController: HostAbortController,
  AbortSignal: HostAbortSignal,
  atob,
  btoa,
  setTimeout: setTimer,
  clearTimeout: clearTimer,
  setInterval: setRepeatingTimer,
  clearInterval: clearTimer,
  crypto: {
    getRandomValues<T extends Uint8Array>(target: T): T {
      target.set(native.randomBytes(target.length));
      return target;
    },
  },
  performance: { now: () => native.now() },
  // Bundled libraries log through console; script output has its own console.
  console: { log: silent, info: silent, warn: silent, error: silent, debug: silent },
});

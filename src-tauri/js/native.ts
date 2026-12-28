/**
 * Bridge to the Rust host. `__native` is installed by `script/host.rs`; the
 * payloads of driver operations are plain BSON documents in both directions.
 */
interface Native {
  op(id: number, name: string, payload: Uint8Array): void;
  timer(id: number, ms: number): void;
  emit(json: string): void;
  reply(id: number, ok: boolean, json: string): void;
  now(): number;
  randomBytes(length: number): Uint8Array;
  utf8Encode(text: string): Uint8Array;
  utf8Decode(bytes: Uint8Array, fatal: boolean): string;
  createContext(): object;
  runInContext(global: object, code: string, filename: string): unknown;
}

declare const __native: Native;
export const native = __native;

type Settle = { resolve: (bytes: Uint8Array) => void; reject: (error: unknown) => void };

let nextId = 0;
const operations = new Map<number, Settle>();
const timers = new Map<number, () => void>();

/** Start a Rust operation; rejects with the plain error object Rust sent. */
export function startOperation(name: string, payload: Uint8Array): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    operations.set(id, { resolve, reject });
    native.op(id, name, payload);
  });
}

export function finishOperation(id: number, bytes: Uint8Array | undefined, error: string | undefined): void {
  const settle = operations.get(id);
  operations.delete(id);
  if (error === undefined) settle?.resolve(bytes!);
  else settle?.reject(JSON.parse(error));
}

export function fireTimer(id: number): void {
  const callback = timers.get(id);
  timers.delete(id);
  callback?.();
}

/** Numeric handle with the `unref`/`ref` calls Node code makes on timers. */
class TimerHandle {
  constructor(readonly id: number) {}
  unref(): this { return this; }
  ref(): this { return this; }
}

export function setTimer(callback: () => void, ms = 0): TimerHandle {
  const id = ++nextId;
  timers.set(id, callback);
  native.timer(id, Math.max(0, Math.min(Number(ms) || 0, 2_147_483_647)));
  return new TimerHandle(id);
}

export function setRepeatingTimer(callback: () => void, ms = 0): { handle: TimerHandle } & TimerHandle {
  const repeating = new TimerHandle(0) as TimerHandle & { handle: TimerHandle };
  const schedule = () => {
    repeating.handle = setTimer(() => {
      schedule();
      callback();
    }, ms);
  };
  schedule();
  return repeating;
}

export function clearTimer(handle: unknown): void {
  if (!(handle instanceof TimerHandle)) return;
  timers.delete(((handle as { handle?: TimerHandle }).handle ?? handle).id);
}

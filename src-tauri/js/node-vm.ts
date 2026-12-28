/** The part of `node:vm` the engine uses, over real V8 contexts. */
import { native } from './native.js';

type Sandbox = Record<string, unknown>;

/** Contextified sandbox -> its global object. */
const globals = new WeakMap<object, object>();

/** Expose sandbox keys as live globals, so `use()` can swap `db`. */
function linkGlobals(sandbox: Sandbox, global: object): void {
  for (const key of Object.keys(sandbox)) {
    if (Object.getOwnPropertyDescriptor(global, key)?.get) continue;
    Object.defineProperty(global, key, {
      configurable: true,
      enumerable: true,
      get: () => sandbox[key],
      set: (value: unknown) => { sandbox[key] = value; },
    });
  }
}

/** Strings can never become code in a new context; Rust disables it. */
function createContext(sandbox: Sandbox, _options?: unknown): Sandbox {
  globals.set(sandbox, native.createContext());
  return sandbox;
}

function runInContext(code: string, sandbox: Sandbox, options: { filename?: string } = {}): unknown {
  const global = globals.get(sandbox)!;
  linkGlobals(sandbox, global);
  return native.runInContext(global, code, options.filename ?? 'script.js');
}

class Script {
  constructor(private readonly code: string, private readonly options: { filename?: string } = {}) {}
  runInContext(sandbox: Sandbox): unknown { return runInContext(this.code, sandbox, this.options); }
}

export default { createContext, runInContext, Script };

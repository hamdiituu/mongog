/**
 * Vitest setup: a `__native` whose driver operations run in the Rust process
 * built from `examples/driver-ops.rs`. Only the driver part of the host is
 * replaced; everything else is provided by Node itself.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';

type Pending = { id: number };

let child: ChildProcessWithoutNullStreams | undefined;
let finish: (id: number, bytes: Uint8Array | undefined, error: string | undefined) => void;

function server(): ChildProcessWithoutNullStreams {
  if (child) return child;
  child = spawn(process.env.MONGOG_DRIVER_OPS!, { stdio: ['pipe', 'pipe', 'inherit'] }) as unknown as ChildProcessWithoutNullStreams;
  createInterface({ input: child.stdout }).on('line', (line) => {
    const { id, ok, value } = JSON.parse(line) as Pending & { ok: boolean; value: string };
    if (ok) finish(id, new Uint8Array(Buffer.from(value, 'base64')), undefined);
    else finish(id, undefined, value);
  });
  process.once('exit', () => child?.kill());
  return child;
}

Object.assign(globalThis, {
  __native: {
    op(id: number, name: string, payload: Uint8Array): void {
      server().stdin.write(`${JSON.stringify({ id, name, payload: Buffer.from(payload).toString('base64') })}\n`);
    },
  },
});

({ finishOperation: finish } = await import('./native.js'));

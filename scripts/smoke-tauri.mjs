/**
 * Starts a built Tauri app and waits until its interface asks for updates: then
 * the window, the page, the IPC and the backend work on this system.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { packageMetadata, parseArguments } from './release-utils.mjs';

const TIMEOUT = 60_000;
const executable = parseArguments(process.argv.slice(2)).get('executable');
if (typeof executable !== 'string') throw new Error('--executable is required.');

const { promise: asked, resolve: succeed, reject: fail } = Promise.withResolvers();
const feed = createServer((request, response) => {
  response.end(`version: "${packageMetadata.version}"\nfiles:\n  - url: "a"\n    sha512: "a"\n    size: 1\n`);
  succeed(request.url);
});
await new Promise((resolve) => { feed.listen(0, '127.0.0.1', resolve); });

const app = spawn(executable, [], {
  env: {
    ...process.env,
    MONGOG_E2E_USER_DATA: mkdtempSync(path.join(tmpdir(), 'mongog-smoke-')),
    MONGOG_UPDATE_FEED_URL: `http://127.0.0.1:${feed.address().port}/update`,
  },
  stdio: 'inherit',
});
app.once('error', fail);
app.once('exit', (code, signal) => fail(new Error(`The app stopped early: ${code ?? signal}`)));
const timer = setTimeout(() => fail(new Error('The interface did not start in time.')), TIMEOUT);
try {
  console.log(`The interface started and requested ${await asked}.`);
} finally {
  clearTimeout(timer);
  app.kill();
  feed.close();
  feed.closeAllConnections();
}

# Tauri + Rust version

`src-tauri` holds a second desktop shell for the same React/Monaco interface: a
Rust backend replaces Electron's main process and the query runtime. Releases
are built from it; the Electron code stays until the first one is confirmed.

## Where things live

- `src/tauri/main.tsx`: entry of the interface; gives it `window.mongog` over
  Tauri's IPC (`src/shared/ipc/desktop-api.ts` is shared with the preload).
- `src-tauri/src/shell.rs`: window, native dialogs, sender check, closing.
- `src-tauri/src/ipc/`: one handler per channel. Payloads are checked against
  the zod schemas of `src/shared/ipc`, exported as JSON Schema by
  `src-tauri/js/vite.config.mts`.
- `src-tauri/js` and `src-tauri/src/script/`: user scripts run in an embedded V8
  whose `db` calls the Rust driver. Driver methods are supported one by one, so
  a method that is missing there needs an entry in both.
- `src-tauri/src/maintenance.rs` and `src/query-runtime/admin/maintenance.ts`
  implement Explorer maintenance, Properties and index visibility. Properties
  shows `dbStats` with no collection, combined `$collStats` rows for collections,
  and the source and pipeline for views. Validator and view edits use `collMod`.
- `src-tauri/src/vault.rs`: secrets under a key in the system credential store.
  `vault/electron.rs` reads the ones saved by the Electron versions, which are
  stored anew when their connection is opened.
- `src-tauri/src/update.rs`: updates from the existing `/update` feed. Windows
  opens the website; macOS and RPM Linux download, check SHA-512 and install on
  restart. macOS also requires the signature of the running app.

## Packages

`tauri.conf.json` takes the version from `package.json`. `entitlements.plist`
lets V8 compile code under macOS's hardened runtime. `installer.nsh` removes the
Electron version on Windows, and the RPM obsoletes the old `mongog` package.

## Commands

Needs Rust 1.95+ and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

```bash
npm run tauri dev                  # the app with hot reload of the interface
npm run tauri build                # installer for this system
cd src-tauri && cargo test         # needs the two MONGOG_TEST_* variables below
npm run test:integ:tauri           # the engine's integration specs on Rust
```

The server tests use `MONGOG_TEST_STANDALONE_URI` and
`MONGOG_TEST_REPLICA_SET_URI`; both servers need `enableTestCommands=1`.
`npm run test:integ:tauri` also needs `MONGOG_DRIVER_OPS`, the path of
`cargo build --example driver-ops`.

The E2E specs run the interface in Chromium against the Rust backend, as
Playwright cannot drive the system webviews:

```bash
npm run build:frontend && (cd src-tauri && cargo build --example desktop-ipc)
MONGOG_E2E_TARGET=tauri MONGOG_DESKTOP_IPC=src-tauri/target/debug/examples/desktop-ipc \
  npm run test:e2e
```

They miss problems of the webviews themselves, such as APIs that WebKit lacks,
so also open the built app.

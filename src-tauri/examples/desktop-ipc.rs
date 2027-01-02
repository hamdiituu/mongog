//! Serves the interface's requests over stdio so that the Playwright tests can
//! run the real interface in Chromium against the Rust backend. One JSON object
//! per line: `{id, channel, payload}` in, `{id, result}` out, and events as
//! `{event, payload}`. File dialogs go out as `{dialog, kind, options}` and are
//! answered by `{dialog, paths}`.
use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use mongog_lib::ipc::{Config, DialogAnswer, Dialogs, Ipc, OpenDialog, SaveDialog};
use mongog_lib::storage::Database;
use mongog_lib::update::{Feed, Source, device_id};
use mongog_lib::vault::{KeyStore, SecretVault};
use serde_json::{Value, json};
use tokio::sync::oneshot;

/// Test machines have no credential store.
struct FileKeyStore(PathBuf);

impl KeyStore for FileKeyStore {
    fn load(&self) -> Result<Option<String>, String> {
        Ok(std::fs::read_to_string(&self.0).ok())
    }

    fn save(&self, key: &str) -> Result<(), String> {
        std::fs::write(&self.0, key).map_err(|error| error.to_string())
    }
}

fn send(message: Value) {
    let mut out = std::io::stdout().lock();
    writeln!(out, "{message}").and_then(|()| out.flush()).expect("the test reads stdout");
}

#[derive(Clone, Default)]
struct TestDialogs {
    next: Arc<AtomicU64>,
    waiting: Arc<Mutex<HashMap<u64, oneshot::Sender<Vec<PathBuf>>>>>,
}

impl TestDialogs {
    fn ask(&self, kind: &str, options: Value) -> DialogAnswer<Vec<PathBuf>> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (sender, receiver) = oneshot::channel();
        self.waiting.lock().unwrap().insert(id, sender);
        send(json!({ "dialog": id, "kind": kind, "options": options }));
        Box::pin(async move { receiver.await.unwrap_or_default() })
    }
}

impl Dialogs for TestDialogs {
    fn open(&self, options: OpenDialog) -> DialogAnswer<Vec<PathBuf>> {
        self.ask("showOpenDialog", json!({ "title": options.title }))
    }

    fn save(&self, options: SaveDialog) -> DialogAnswer<Option<PathBuf>> {
        let paths = self.ask("showSaveDialog", json!({ "title": options.title, "defaultPath": options.filename }));
        Box::pin(async move { paths.await.pop() })
    }
}

#[tokio::main]
async fn main() {
    let variable = |name: &str| std::env::var(name).ok().filter(|value| !value.is_empty());
    let directory = PathBuf::from(variable("MONGOG_E2E_USER_DATA").expect("MONGOG_E2E_USER_DATA is set"));
    let db = Arc::new(Database::open(&directory.join("mongog.db")).unwrap());
    let dialogs = TestDialogs::default();
    let cache = variable("MONGOG_UPDATE_E2E_CACHE_PATH").map_or_else(|| directory.clone(), PathBuf::from);
    let feed = || {
        let url = variable("MONGOG_UPDATE_FEED_URL")?;
        let db = db.clone();
        Some(Source::Feed(Feed { url, device_id: Arc::new(move || device_id(&db)), cache: cache.clone() }))
    };
    let update_source = variable("MONGOG_UPDATE_E2E_VERSION").map(Source::Fixed).or_else(feed);
    let package: Value = serde_json::from_str(include_str!("../../package.json")).unwrap();
    let ipc = Arc::new(Ipc::new(Config {
        vault: SecretVault::new(db.clone(), Box::new(FileKeyStore(directory.join("vault-key")))),
        db,
        emit: Arc::new(|name, payload| send(json!({ "event": name, "payload": payload }))),
        dialogs: Box::new(dialogs.clone()),
        update_source,
        restart: Box::new(|| ()),
        version: package["version"].as_str().unwrap().into(),
    }));
    let (service, runtime) = (ipc.clone(), tokio::runtime::Handle::current());
    let reader = move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            let mut message: Value = serde_json::from_str(&line).unwrap();
            if let Some(id) = message["dialog"].as_u64() {
                let paths = serde_json::from_value(message["paths"].take()).unwrap();
                if let Some(sender) = dialogs.waiting.lock().unwrap().remove(&id) {
                    let _ = sender.send(paths);
                }
                continue;
            }
            let ipc = service.clone();
            runtime.spawn(async move {
                let channel = message["channel"].as_str().unwrap_or_default().to_owned();
                let result = ipc.call(&channel, message["payload"].take()).await;
                send(json!({ "id": message["id"], "result": result }));
            });
        }
    };
    // Ends when the test closes stdin.
    tokio::task::spawn_blocking(reader).await.unwrap();
    ipc.close().await;
}

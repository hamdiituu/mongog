//! Serves `DriverOps` over stdio so the TypeScript integration tests can run
//! against the Rust driver (`npm run test:integ:tauri`). One JSON object per
//! line: `{id, name, payload}` in, `{id, ok, value}` out; BSON is base64.
use std::io::{BufRead, Write};

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use mongodb::Client;
use mongog_lib::script::DriverOps;
use serde_json::{Value, json};

#[tokio::main]
async fn main() {
    // Tests always open their own clients, so client 0 is never contacted.
    let unused = Client::with_uri_str("mongodb://127.0.0.1:1").await.unwrap();
    let ops = DriverOps::new(unused);
    let runtime = tokio::runtime::Handle::current();
    let reader = std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            let request: Value = serde_json::from_str(&line).unwrap();
            let ops = ops.clone();
            runtime.spawn(async move {
                let name = request["name"].as_str().unwrap().to_owned();
                let payload = STANDARD.decode(request["payload"].as_str().unwrap()).unwrap();
                let (ok, value) = match ops.run(name, payload).await {
                    Ok(bytes) => (true, STANDARD.encode(bytes)),
                    Err(error) => (false, error),
                };
                let mut out = std::io::stdout().lock();
                writeln!(out, "{}", json!({ "id": request["id"], "ok": ok, "value": value })).unwrap();
                out.flush().unwrap();
            });
        }
    });
    tokio::task::spawn_blocking(move || reader.join()).await.unwrap().unwrap();
}

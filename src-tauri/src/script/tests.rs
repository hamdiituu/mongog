//! V8 host tests. Those that need a server read the same variables as the
//! TypeScript integration tests and are skipped without them.
use std::sync::{Arc, Mutex};
use std::time::Duration;

use mongodb::Client;
use mongodb::bson::{Document, doc};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use super::*;
use crate::error::Category;
use crate::mongo::open_client;

struct Fixture {
    host: Arc<ScriptHost>,
    events: mpsc::UnboundedReceiver<Value>,
    database: String,
    client: Client,
}

impl Fixture {
    async fn new(uri: &str) -> Self {
        let opened = open_client(uri, &doc! {}).await.unwrap();
        let ops = DriverOps::new(opened.client.clone());
        let (sender, events) = mpsc::unbounded_channel();
        let sender = Mutex::new(sender);
        let host = ScriptHost::start(HostConfig {
            run_op: Box::new(move |name, payload| Box::pin(ops.clone().run(name, payload))),
            emit: Box::new(move |event| drop(sender.lock().unwrap().send(event))),
        })
        .await
        .unwrap();
        host.call("init", json!({ "info": opened.info().to_string(), "timeoutMS": opened.timeout_ms })).await.unwrap();
        Self { host, events, database: format!("mongog_rust_{}", crate::util::new_id()), client: opened.client }
    }

    async fn start(&self, id: &str, source: &str, mode: &str) {
        let request = json!({ "connectionId": "c", "database": self.database, "source": source, "mode": mode });
        self.host.call("execute", json!({ "request": request, "executionId": id })).await.unwrap();
    }

    /// Run a script to its end; returns (final status, results, errors).
    async fn run(&mut self, source: &str, mode: &str) -> (String, Vec<Value>, Vec<Value>) {
        self.start("run", source, mode).await;
        let (mut results, mut errors) = (vec![], vec![]);
        loop {
            let event = self.events.recv().await.unwrap()["event"].take();
            match event["type"].as_str().unwrap() {
                "result" => results.push(event["result"].clone()),
                "statement-error" => errors.push(event["error"].clone()),
                "execution-finished" => return (event["status"].as_str().unwrap().into(), results, errors),
                _ => {}
            }
        }
    }

    async fn drop_database(self) {
        self.client.database(&self.database).drop().await.unwrap();
    }
}

fn server(name: &str) -> Option<String> {
    let uri = std::env::var(name).ok();
    if uri.is_none() {
        eprintln!("skipped: {name} is not set");
    }
    uri
}

/// No server behind it: enough for scripts that never reach the database.
const NOWHERE: &str = "mongodb://127.0.0.1:1/?serverSelectionTimeoutMS=200";

#[tokio::test(flavor = "multi_thread")]
async fn helpers_and_language_features_work_without_a_server() {
    let mut fixture = Fixture::new(NOWHERE).await;
    let host = fixture.host.clone();
    let parsed = host.call("parseDocument", json!({ "source": "{a: ObjectId('0123456789abcdef01234567')}" })).await;
    assert!(parsed.unwrap().as_str().unwrap().contains("$oid"));
    let error = host.call("parseDocument", json!({ "source": "{a: process.exit()}" })).await.unwrap_err();
    assert_eq!(error.category, Category::Validation);
    let translated = host.call("translateSql", json!({ "source": "select * from users where age > 3" })).await.unwrap();
    assert!(translated.to_string().contains("$gt"), "{translated}");

    let (status, results, errors) = fixture
        .run(
            "const wait = new Promise(done => done(20));\n[await wait, 'ğ🙂', [1,2].map(x => x * 2)].join('|');",
            "trusted",
        )
        .await;
    assert_eq!((status.as_str(), errors.len()), ("completed", 0), "{errors:?}");
    assert_eq!(results[0]["value"]["ejson"], "\"20|ğ🙂|2,4\"");
}

#[tokio::test(flavor = "multi_thread")]
async fn scripts_cannot_reach_the_host() {
    let mut fixture = Fixture::new(NOWHERE).await;
    for source in [
        "eval('1')",
        "(0, print.constructor)('return 1')()",
        "[].constructor.constructor('return this')()",
        "(async () => {}).constructor('return 1')()",
        "__native.op(1, 'command', null)",
        "__host.call(1, 'init', '{}')",
        "print.constructor('return __native')()",
        "client.constructor.constructor('return __native')()",
        "WebAssembly.Module",
        "require('node:fs')",
    ] {
        let (status, results, _) = fixture.run(source, "trusted").await;
        assert_eq!(status, "failed", "{source}: {results:?}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stuck_script_is_stopped_by_terminate() {
    let fixture = Fixture::new(NOWHERE).await;
    let (host, start) = (fixture.host.clone(), fixture.host.clone());
    let database = fixture.database.clone();
    let stuck = tokio::spawn(async move {
        let request =
            json!({ "connectionId": "c", "database": database, "source": "while (true) {}", "mode": "trusted" });
        start.call("execute", json!({ "request": request, "executionId": "stuck" })).await
    });
    tokio::time::sleep(Duration::from_millis(500)).await;
    let cancel =
        tokio::time::timeout(Duration::from_millis(200), host.call("cancel", json!({ "executionId": "stuck" })));
    assert!(cancel.await.is_err(), "a busy isolate cannot answer");
    host.terminate();
    let _ = tokio::time::timeout(Duration::from_secs(5), stuck).await.unwrap();
    let error = host.call("cancel", json!({ "executionId": "stuck" })).await.unwrap_err();
    assert_eq!(error.category, Category::UtilityProcessCrash);
    assert!(!host.is_alive());
}

#[tokio::test(flavor = "multi_thread")]
async fn running_out_of_memory_stops_only_the_script() {
    let fixture = Fixture::new(NOWHERE).await;
    let source = "const hold = []; while (true) hold.push(new Array(1e5).fill(1.5));";
    let request = json!({ "connectionId": "c", "database": "x", "source": source, "mode": "trusted" });
    let error = fixture.host.call("execute", json!({ "request": request, "executionId": "oom" })).await.unwrap_err();
    assert!(error.message.contains("too much memory"), "{error}");
    assert!(!fixture.host.is_alive());
}

#[tokio::test(flavor = "multi_thread")]
async fn runs_scripts_against_a_server() {
    let Some(uri) = server("MONGOG_TEST_STANDALONE_URI") else { return };
    let mut fixture = Fixture::new(&uri).await;
    let (status, results, errors) = fixture
        .run(
            r#"
const users = db.collection("users");
users.insertMany(Array.from({ length: 120 }, (_, n) => ({ _id: n, name: "user" + n, big: "x".repeat(1000) })));
users.find({ _id: { $gte: 10 } }).sort({ _id: 1 });
users.countDocuments({});
let total = 0;
for (const user of users.find({}).batchSize(7)) total += user._id;
total;
"#,
            "query",
        )
        .await;
    assert_eq!(status, "completed", "{errors:?}");
    assert_eq!(results[0]["insertedCount"], 120);
    assert_eq!(results[1]["hasMore"], true);
    let next = json!({ "operationId": "o", "cursorId": results[1]["cursorId"], "pageSize": 20 });
    let page = fixture.host.call("cursorNext", next).await.unwrap();
    assert_eq!(page["documents"].as_array().unwrap().len(), 20);
    assert!(results[2]["value"]["ejson"].as_str().unwrap().contains("120"));
    assert!(results[3]["value"]["ejson"].as_str().unwrap().contains("7140"));
    let (status, results, errors) = fixture
        .run(
            r#"
const first = db.getCollection("users").findOne({ _id: 0 }, { name: 1 });
db.users.find({ name: first.name }, { name: 1, _id: 0 }).pretty();
"#,
            "query",
        )
        .await;
    assert_eq!(status, "completed", "{errors:?}");
    assert_eq!(results[0]["kind"], "documents");
    let row: Value = serde_json::from_str(results[0]["documents"][0]["ejson"].as_str().unwrap()).unwrap();
    assert_eq!(row, json!({ "name": "user0" }));
    let (_, _, errors) = fixture.run("db.collection('users').insertOne({ _id: 1 });", "query").await;
    assert_eq!(errors[0]["category"], "DuplicateKey");
    let users = fixture.client.database(&fixture.database).collection::<Document>("users");
    assert_eq!(users.count_documents(doc! {}).await.unwrap(), 120);
    fixture.drop_database().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn transactions_and_change_streams_work_on_a_replica_set() {
    let Some(uri) = server("MONGOG_TEST_REPLICA_SET_URI") else { return };
    let mut fixture = Fixture::new(&uri).await;
    let (status, results, errors) = fixture
        .run(
            r#"
const accounts = db.collection("accounts");
await accounts.insertMany([{ _id: "a", n: 200 }, { _id: "b", n: 0 }]);
const stream = accounts.watch([], { maxAwaitTimeMS: 200 });
await stream.tryNext();
const session = client.startSession();
await session.withTransaction(async () => {
  await accounts.updateOne({ _id: "a" }, { $inc: { n: -100 } }, { session });
  await accounts.updateOne({ _id: "b" }, { $inc: { n: 100 } }, { session });
});
try {
  await session.withTransaction(async () => {
    await accounts.deleteMany({}, { session });
    throw new Error("undo");
  });
} catch (error) { print(error.message); }
await session.endSession();
const seen = [await stream.next(), await stream.next()].map(event => event.operationType);
await stream.close();
[seen.join(), (await accounts.find().sort({ _id: 1 }).toArray()).map(a => a.n).join()].join("|");
"#,
            "trusted",
        )
        .await;
    assert_eq!(status, "completed", "{errors:?}");
    assert_eq!(results.last().unwrap()["value"]["ejson"], "\"update,update|100,100\"");
    fixture.drop_database().await;
}

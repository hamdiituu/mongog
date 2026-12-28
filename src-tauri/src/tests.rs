//! Backend tests against real servers. They read the same variables as the
//! TypeScript integration tests and are skipped without them.
use std::sync::{Arc, Mutex};
use std::time::Duration;

use mongodb::bson::{Document, doc, oid::ObjectId};
use serde_json::{Value, json};

use crate::audit::AuditService;
use crate::collection::{self, BulkChange, FindInput};
use crate::connections::{Connections, DraftRequest, ProfileUpdate};
use crate::error::Category;
use crate::expression::Expressions;
use crate::mongo::Namespace;
use crate::runtime::{Runtime, StreamInput};
use crate::storage::Database;
use crate::supervisor::{ENGINE_EVENT, Supervisor};
use crate::vault::{SecretVault, tests::MemoryStore};
use crate::{admin, database, schema};

struct Fixture {
    supervisor: Arc<Supervisor>,
    connections: Connections,
    runtime: Arc<Runtime>,
    expressions: Expressions,
    profile_id: String,
    database: String,
    events: Arc<Mutex<Vec<(String, Value)>>>,
    db: Arc<Database>,
    _directory: tempfile::TempDir,
}

fn input<T: serde::de::DeserializeOwned>(value: Value) -> T {
    serde_json::from_value(value).unwrap()
}

impl Fixture {
    async fn new(variable: &str) -> Option<Self> {
        let Ok(uri) = std::env::var(variable) else {
            eprintln!("skipped: {variable} is not set");
            return None;
        };
        let directory = tempfile::tempdir().unwrap();
        let db = Arc::new(Database::open(&directory.path().join("test.db")).unwrap());
        let events = Arc::new(Mutex::new(vec![]));
        let sink = events.clone();
        let audit = Arc::new(AuditService::new(db.clone(), |_| ()));
        let emit = Arc::new(move |name: &str, payload| sink.lock().unwrap().push((name.to_owned(), payload)));
        let supervisor = Supervisor::new(audit, emit, 0);
        let vault = SecretVault::new(db.clone(), Box::new(MemoryStore::default()));
        let connections = Connections::new(db.clone(), vault, supervisor.clone());
        let update: ProfileUpdate = input(json!({ "name": "Test", "uri": uri }));
        let profile_id = connections.create_profile(update).unwrap().id;
        connections.connect(&profile_id).await.unwrap();
        Some(Self {
            runtime: supervisor.get(&profile_id).unwrap(),
            supervisor,
            connections,
            expressions: Expressions::default(),
            profile_id,
            database: format!("mongog_rust_{}", &ObjectId::new().to_hex()[12..]),
            events,
            db,
            _directory: directory,
        })
    }

    fn namespace(&self, collection: &str) -> Namespace {
        Namespace { database: self.database.clone(), collection: collection.into() }
    }

    async fn seed(&self, collection: &str, documents: Vec<Document>) {
        self.runtime.server.collection(&self.namespace(collection)).insert_many(documents).await.unwrap();
    }

    async fn find(&self, options: Value) -> crate::error::Result<Value> {
        let mut request =
            json!({ "database": self.database, "collection": "items", "filterEjson": "{}", "pageSize": 2 });
        request.as_object_mut().unwrap().extend(options.as_object().unwrap().clone());
        let find: FindInput = input(request);
        let (page, more) = collection::find_page(&self.runtime.server, &self.expressions, &find, None).await?;
        Ok(self.runtime.pages.insert("tab", format!("{}.items", self.database), page, more))
    }

    /// Wait for an event of one name that matches.
    async fn event(&self, name: &str, matches: impl Fn(&Value) -> bool) -> Value {
        for _ in 0..400 {
            let found = {
                let events = self.events.lock().unwrap();
                events
                    .iter()
                    .find(|(event, payload)| event == name && matches(payload))
                    .map(|(_, payload)| payload.clone())
            };
            if let Some(payload) = found {
                return payload;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("no {name} event matched in {:#?}", self.events.lock().unwrap());
    }

    async fn finish(self) {
        self.supervisor.get(&self.profile_id).unwrap().server.client.database(&self.database).drop().await.unwrap();
        self.supervisor.close_all().await;
    }
}

const STANDALONE: &str = "MONGOG_TEST_STANDALONE_URI";
const REPLICA_SET: &str = "MONGOG_TEST_REPLICA_SET_URI";

fn ids(page: &Value) -> Vec<String> {
    let id = |envelope: &Value| {
        let document: Value = serde_json::from_str(envelope["ejson"].as_str().unwrap()).unwrap();
        document["_id"]["$numberInt"].as_str().unwrap().to_owned()
    };
    page["documents"].as_array().unwrap().iter().map(id).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn documents_are_paged_and_counted() {
    let Some(fixture) = Fixture::new(STANDALONE).await else { return };
    fixture.seed("items", (0..5).map(|n| doc! { "_id": n, "same": 1, "l": 5i64 }).collect()).await;
    let first = fixture.find(json!({ "sortEjson": "{ same: 1 }" })).await.unwrap();
    assert_eq!((ids(&first), &first["hasMore"]), (vec!["0".into(), "1".into()], &json!(true)));
    let last = fixture.find(json!({ "skip": 4, "projectionEjson": "{ same: 1 }" })).await.unwrap();
    assert_eq!((ids(&last), &last["hasMore"]), (vec!["4".into()], &json!(false)));
    let filtered = fixture.find(json!({ "filterEjson": "{ _id: { $gte: 3 } }" })).await.unwrap();
    assert_eq!(ids(&filtered), ["3", "4"]);

    let snapshot = fixture.runtime.cursor_documents(first["cursorId"].as_str().unwrap()).await.unwrap();
    assert_eq!(snapshot[0], doc! { "_id": 0, "same": 1, "l": 5i64 }.into());
    let error = fixture.find(json!({ "filterEjson": "{ $where: '1' }" })).await.unwrap_err();
    assert_eq!(error.category, Category::Validation);
    let error = fixture.find(json!({ "filterEjson": "{ $nope: 1 }" })).await.unwrap_err();
    assert_eq!(error.category, Category::MongoDBCommand);

    let count = |filter| {
        let (server, namespace) = (&fixture.runtime.server, fixture.namespace("items"));
        let expressions = &fixture.expressions;
        async move { collection::count(server, expressions, &namespace, filter, Some(0)).await.unwrap() }
    };
    assert_eq!(count("{ _id: { $lt: 2 } }").await, json!({ "count": 2 }));
    fixture.finish().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn writes_refuse_documents_that_changed() {
    let Some(fixture) = Fixture::new(STANDALONE).await else { return };
    let (server, expressions, items) = (&fixture.runtime.server, &fixture.expressions, fixture.namespace("items"));
    let inserted = collection::insert(server, expressions, &items, "{ _id: 1, n: 1.5 }").await.unwrap();
    assert_eq!(inserted["insertedId"]["byteSize"], json!(inserted["insertedId"]["ejson"].as_str().unwrap().len()));
    let duplicate = collection::insert(server, expressions, &items, r#"{"_id": 1}"#).await.unwrap_err();
    assert_eq!(duplicate.category, Category::DuplicateKey);

    let original = r#"{"_id":{"$numberInt":"1"},"n":{"$numberDouble":"1.5"}}"#;
    let replaced = collection::replace(server, expressions, &items, original, "{ _id: 1, n: 2 }").await.unwrap();
    assert_eq!(replaced["modifiedCount"], 1);
    let stale = collection::replace(server, expressions, &items, original, "{ _id: 1, n: 3 }").await.unwrap_err();
    assert_eq!(stale.category, Category::StaleDocument);
    let moved = collection::replace(server, expressions, &items, original, "{ _id: 2 }").await.unwrap_err();
    assert_eq!(moved.message, "The immutable _id field cannot be changed.");
    let missing = collection::delete(server, expressions, &items, "{ _id: 9 }").await.unwrap_err();
    assert_eq!(missing.category, Category::NotFound);

    collection::insert(server, expressions, &items, "{ _id: 2, n: 1 }").await.unwrap();
    let originals = ["{ _id: 1, n: 2 }".to_owned(), "{ _id: 2, n: 99 }".into()];
    let set: BulkChange =
        input(json!({ "kind": "field", "path": "a.b", "operation": "set", "valueEjson": "NumberLong(7)" }));
    let updated = collection::bulk_update(server, expressions, &items, &originals, &set).await.unwrap();
    assert_eq!((&updated["modifiedCount"], &updated["failedCount"]), (&json!(1), &json!(1)));
    assert_eq!(updated["items"][1]["error"]["category"], "StaleDocument");
    let one = server.collection(&items).find_one(doc! { "_id": 1 }).await.unwrap().unwrap();
    assert_eq!(one, doc! { "_id": 1, "n": 2, "a": { "b": 7i64 } });

    let originals = ["{ _id: 2, n: 1 }".to_owned()];
    let replace: BulkChange = input(json!({ "kind": "replace", "documentsEjson": ["{ _id: 2, z: 1 }"] }));
    let replaced = collection::bulk_update(server, expressions, &items, &originals, &replace).await.unwrap();
    assert_eq!(replaced["matchedCount"], 1);
    let deleted = collection::bulk_delete(server, expressions, &items, &["{ _id: 2, z: 1 }".into()]).await.unwrap();
    assert_eq!((&deleted["deletedCount"], &deleted["failedCount"]), (&json!(1), &json!(0)));
    let twice = ["{ _id: 1 }".to_owned(), "{ _id: 1 }".into()];
    let error = collection::bulk_delete(server, expressions, &items, &twice).await.unwrap_err();
    assert_eq!(error.message, "Original documents contain a duplicate _id value.");
    fixture.finish().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn databases_collections_and_indexes_are_managed() {
    let Some(fixture) = Fixture::new(STANDALONE).await else { return };
    let (server, items) = (&fixture.runtime.server, fixture.namespace("items"));
    let created = database::create(server, &fixture.database, "items").await.unwrap();
    assert_eq!(created["collection"], "items");
    let upper = fixture.database.to_uppercase();
    assert!(database::create(server, &upper, "x").await.unwrap_err().message.contains("already exists"));
    let databases = database::list_databases(server).await.unwrap();
    assert!(databases.as_array().unwrap().contains(&json!({ "name": fixture.database })));

    fixture.seed("items", vec![doc! { "_id": 1, "tag": "Needle", "nested": { "x": 1 } }]).await;
    let mut index = json!({
        "database": fixture.database, "collection": "items", "keysEjson": r#"{"tag": 1, "n": -1}"#,
        "unique": true, "expireAfterSeconds": null, "partialFilterEjson": r#"{"n": {"$gt": 0}}"#,
    });
    assert_eq!(admin::create_index(server, &input(index.clone())).await.unwrap()["name"], "tag_1_n_-1");
    index["keysEjson"] = json!("{}");
    assert!(admin::create_index(server, &input(index)).await.is_err());
    let indexes = admin::list_indexes(server, &items).await.unwrap();
    assert_eq!((&indexes[0]["name"], &indexes[1]["unique"]), (&json!("_id_"), &json!(true)));
    assert!(indexes[1]["partialFilterExpression"]["ejson"].as_str().unwrap().contains("$gt"));
    admin::drop_index(server, &items, "tag_1_n_-1").await.unwrap();
    assert!(admin::drop_index(server, &items, "_id_").await.is_err());

    let explain = json!({
        "database": fixture.database, "collection": "items", "filterEjson": r#"{"tag": "x"}"#,
        "sortEjson": r#"{"tag": 1}"#, "verbosity": "executionStats",
    });
    let plan = admin::explain(server, &input(explain)).await.unwrap();
    assert!(plan["ejson"].as_str().unwrap().contains("executionStats"));
    let search = input(json!({ "database": fixture.database, "text": " needle " }));
    let found = admin::global_search(server, &search).await.unwrap();
    assert_eq!((found["matches"].as_array().unwrap().len(), &found["truncated"]), (1, &json!(false)));
    let sample = schema::sample(server, &items, None).await.unwrap();
    assert_eq!((&sample["sampledCount"], sample["fields"].as_array().unwrap().len()), (&json!(1), 4));

    collection::rename(server, &items, "renamed").await.unwrap();
    let names = database::list_collections(server, &fixture.database).await.unwrap();
    assert_eq!(names, json!([{ "name": "renamed", "type": "collection" }]));

    let target = format!("{}_new", fixture.database);
    assert_eq!(database::preflight_rename(server, &fixture.database, &target).await.unwrap(), ["renamed"]);
    database::move_collection(server, &fixture.database, &target, "renamed").await.unwrap();
    assert!(database::preflight_rename(server, &fixture.database, &target).await.is_err());
    database::drop(server, &target).await.unwrap();
    fixture.finish().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn grid_fs_files_round_trip() {
    let Some(fixture) = Fixture::new(STANDALONE).await else { return };
    let (server, directory) = (&fixture.runtime.server, tempfile::tempdir().unwrap());
    let (source, target) = (directory.path().join("in.bin"), directory.path().join("out.bin"));
    let content: Vec<u8> = (0..700_000u32).map(|n| n as u8).collect();
    std::fs::write(&source, &content).unwrap();
    let uploaded =
        admin::upload_file(server, &fixture.database, "fs", &source, Some(r#"{"kind": "test"}"#)).await.unwrap();
    assert_eq!((&uploaded["filename"], &uploaded["length"]), (&json!("in.bin"), &json!(700_000)));
    let id = uploaded["id"]["ejson"].as_str().unwrap();
    let files = admin::list_files(server, &fixture.database, "fs", 10).await.unwrap();
    assert_eq!((&files[0]["id"], &files[0]["length"]), (&uploaded["id"], &json!(700_000)));
    assert!(files[0]["metadata"]["ejson"].as_str().unwrap().contains("test"));
    admin::download_file(server, &fixture.database, "fs", id, &target).await.unwrap();
    assert_eq!(std::fs::read(&target).unwrap(), content);
    admin::delete_file(server, &fixture.database, "fs", id).await.unwrap();
    assert!(admin::delete_file(server, &fixture.database, "fs", id).await.is_err());
    assert!(admin::delete_file(server, &fixture.database, "fs", "1").await.is_err());
    fixture.finish().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn scripts_run_page_and_cancel_through_the_runtime() {
    let Some(fixture) = Fixture::new(STANDALONE).await else { return };
    fixture.seed("items", (0..3).map(|n| doc! { "_id": n }).collect()).await;
    let request = |source: &str, run_id: &str| {
        json!({
            "database": fixture.database, "source": source, "mode": "query", "tabId": "tab", "runId": run_id, "pageSize": 2,
        })
    };
    fixture.runtime.execute(request("db.collection('items').find()", "r1")).await.unwrap();
    let result = fixture.event(ENGINE_EVENT, |payload| payload["event"]["type"] == "result").await;
    assert_eq!((&result["connectionId"], &result["runId"]), (&json!(fixture.profile_id), &json!("r1")));
    let cursor = result["event"]["result"]["cursorId"].as_str().unwrap();
    let page = fixture.runtime.next_page(cursor, Some(2), "op").await.unwrap();
    assert_eq!((ids(&page), &page["hasMore"]), (vec!["2".into()], &json!(false)));
    assert_eq!(fixture.runtime.cursor_documents(cursor).await.unwrap(), [doc! { "_id": 2 }.into()]);
    assert!(fixture.runtime.cursor_namespace(cursor).await.unwrap().ends_with(".items"));
    fixture.runtime.close_tab("tab").await.unwrap();
    assert_eq!(fixture.runtime.next_page(cursor, None, "op").await.unwrap_err().category, Category::CursorNotFound);
    assert!(fixture.runtime.is_idle(0));

    // A loop that never yields takes the script engine down, not the connection.
    let finished = |run: &'static str| {
        move |payload: &Value| payload["runId"] == run && payload["event"]["type"] == "execution-finished"
    };
    let stuck = fixture.runtime.execute(request("while (true) {}", "r2")).await.unwrap();
    let waiting = fixture.runtime.execute(request("1", "r3")).await.unwrap();
    fixture.event(ENGINE_EVENT, |payload| payload["executionId"] == json!(stuck)).await;
    assert!(!fixture.runtime.is_idle(0) && waiting != stuck);
    assert_eq!(fixture.runtime.cancel_execution(&stuck).await, "runtime-restarted");
    assert_eq!(fixture.event(ENGINE_EVENT, finished("r2")).await["event"]["status"], "cancelled");
    assert_eq!(fixture.event(ENGINE_EVENT, finished("r3")).await["event"]["status"], "failed");
    fixture.runtime.execute(request("db.collection('items').countDocuments()", "r4")).await.unwrap();
    assert_eq!(fixture.event(ENGINE_EVENT, finished("r4")).await["event"]["status"], "completed");
    assert_eq!(fixture.runtime.cancel_execution(&stuck).await, "not-found");
    fixture.finish().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn closing_a_connection_ends_its_work() {
    let Some(fixture) = Fixture::new(STANDALONE).await else { return };
    let runtime = fixture.runtime.clone();
    let work = tokio::spawn(async move { runtime.work(std::future::pending::<crate::error::Result<()>>()).await });
    let fetch = {
        let runtime = fixture.runtime.clone();
        tokio::spawn(async move { runtime.fetch("op", std::future::pending::<crate::error::Result<()>>()).await })
    };
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(!fixture.runtime.is_idle(0));
    assert!(fixture.runtime.cancel_fetch("op").await.unwrap());
    assert_eq!(fetch.await.unwrap().unwrap_err().category, Category::Cancellation);
    fixture.runtime.lock_job("a").unwrap();
    assert!(fixture.runtime.lock_job("b").is_err() && fixture.runtime.assert_no_job().is_err());
    fixture.runtime.unlock_job("a");
    fixture.supervisor.disconnect(&fixture.profile_id).await;
    assert_eq!(work.await.unwrap().unwrap_err().message, "The connection was closed.");
    assert_eq!(fixture.connections.state(&fixture.profile_id), json!({ "status": "disconnected" }));
    fixture.connections.connect(&fixture.profile_id).await.unwrap();
    fixture.finish().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn change_streams_deliver_events() {
    let Some(fixture) = Fixture::new(REPLICA_SET).await else { return };
    fixture.seed("items", vec![doc! { "_id": 0 }]).await;
    let stream: StreamInput = input(json!({
        "database": fixture.database, "collection": "items", "tabId": "tab",
        "pipelineEjson": "[]", "fullDocument": "updateLookup",
    }));
    let started = fixture.runtime.start_stream(&stream).await.unwrap();
    let id = started["streamId"].as_str().unwrap();
    fixture.seed("items", vec![doc! { "_id": 1 }, doc! { "_id": 2 }]).await;
    let mut events = vec![];
    for _ in 0..5 {
        let polled = fixture.runtime.poll_stream(id, 50).await.unwrap();
        assert_eq!(polled["closed"], false);
        events.extend(polled["events"].as_array().unwrap().clone());
    }
    assert_eq!(events.len(), 2);
    assert!(events[1]["ejson"].as_str().unwrap().contains("fullDocument"));
    fixture.runtime.close_stream(id);
    assert_eq!(fixture.runtime.poll_stream(id, 1).await.unwrap_err().category, Category::CursorNotFound);
    fixture.finish().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn drafts_are_tested_before_they_are_saved() {
    let Some(fixture) = Fixture::new(STANDALONE).await else { return };
    let uri = std::env::var(STANDALONE).unwrap();
    let request = |uri: &str| -> DraftRequest {
        input(json!({
            "draft": {
                "name": "Draft", "groupId": null, "uri": uri, "defaultDatabase": null, "readOnly": true,
                "color": null, "options": { "serverSelectionTimeoutMS": 300 },
            },
            "secretAction": { "mode": "replace", "secret": {} },
        }))
    };
    let tested = fixture.connections.test_draft(&request(&uri)).await;
    assert!(tested["ok"] == true && tested["serverVersion"].as_str().unwrap().starts_with(char::is_numeric));
    let refused = fixture.connections.test_draft(&request("mongodb://127.0.0.1:1")).await;
    assert_eq!((&refused["ok"], &refused["error"]["category"]), (&json!(false), &json!("ServerSelection")));
    let leaking = fixture.connections.test_draft(&request("mongodb://user:hunter2@host")).await;
    assert!(leaking["ok"] == false && !leaking.to_string().contains("hunter2"));

    let saved = fixture.connections.save_draft(request(&uri)).unwrap();
    assert!(saved.read_only && !saved.has_secret);
    let update: ProfileUpdate = input(json!({ "secret": { "password": "pw" }, "color": "#112233" }));
    let updated = fixture.connections.update_profile(&saved.id, update).unwrap();
    assert!(updated.has_secret && updated.color.as_deref() == Some("#112233") && updated.name == "Draft");
    let cleared =
        fixture.connections.update_profile(&saved.id, input(json!({ "color": null, "secret": null }))).unwrap();
    assert!(!cleared.has_secret && cleared.color.is_none());
    fixture.connections.delete_profile(&saved.id).await.unwrap();
    assert!(fixture.db.profile(&saved.id).unwrap().is_none());
    fixture.finish().await;
}

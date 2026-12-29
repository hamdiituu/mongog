//! Backend tests against real servers. They read the same variables as the
//! TypeScript integration tests and are skipped without them.
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::TryStreamExt;
use mongodb::bson::{Document, doc, oid::ObjectId};
use serde_json::{Value, json};

use crate::audit::{AuditContext, AuditService};
use crate::collection::{self, BulkChange, FindInput};
use crate::connections::{Connections, DraftRequest, ProfileUpdate};
use crate::error::Category;
use crate::expression::Expressions;
use crate::mongo::Namespace;
use crate::runtime::{JobKind, Runtime, StreamInput};
use crate::storage::Database;
use crate::supervisor::{ENGINE_EVENT, Emit, Supervisor};
use crate::vault::{SecretVault, tests::MemoryStore};
use crate::{admin, database, export, maintenance, rename, schema, transfer};

mod paste;

struct Fixture {
    supervisor: Arc<Supervisor>,
    audit: Arc<AuditService>,
    connections: Connections,
    runtime: Arc<Runtime>,
    expressions: Arc<Expressions>,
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
        let supervisor = Supervisor::new(audit.clone(), emit, 0);
        let vault = SecretVault::new(db.clone(), Box::new(MemoryStore::default()));
        let connections = Connections::new(db.clone(), vault, supervisor.clone());
        let update: ProfileUpdate = input(json!({ "name": "Test", "uri": uri }));
        let profile_id = connections.create_profile(update).unwrap().id;
        connections.connect(&profile_id).await.unwrap();
        Some(Self {
            runtime: supervisor.get(&profile_id).unwrap(),
            supervisor,
            audit,
            connections,
            expressions: Arc::default(),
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

    fn emit(&self) -> Emit {
        let sink = self.events.clone();
        Arc::new(move |name: &str, payload| sink.lock().unwrap().push((name.to_owned(), payload)))
    }

    /// Wait for the last event of a job.
    async fn finished(&self, name: &str, job_id: &str) -> Value {
        let ended =
            |event: &Value| matches!(event["status"].as_str(), Some("completed" | "failed" | "error" | "cancelled"));
        self.event(name, |event| event["jobId"] == job_id && ended(event)).await
    }

    async fn all(&self, collection: &str) -> Vec<Document> {
        let collection = self.runtime.server.collection(&self.namespace(collection));
        collection.find(doc! {}).sort(doc! { "_id": 1 }).await.unwrap().try_collect().await.unwrap()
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

#[tokio::test]
async fn maintenance_read_only_and_strict_payloads() {
    use crate::ipc::{Config, DialogAnswer, Dialogs, Ipc, OpenDialog, SaveDialog};
    use std::path::PathBuf;
    struct NoDialogs;
    impl Dialogs for NoDialogs {
        fn open(&self, _: OpenDialog) -> DialogAnswer<Vec<PathBuf>> {
            unreachable!()
        }
        fn save(&self, _: SaveDialog) -> DialogAnswer<Option<PathBuf>> {
            unreachable!()
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let db = Arc::new(Database::open(&dir.path().join("ipc.db")).unwrap());
    let ipc = Ipc::new(Config {
        vault: SecretVault::new(db.clone(), Box::new(MemoryStore::default())),
        db,
        emit: Arc::new(|_, _| ()),
        dialogs: Box::new(NoDialogs),
        update_source: None,
        restart: Box::new(|| ()),
        version: "test".into(),
    });
    let profile = ipc
        .call(
            "mongog:conn:create-profile",
            json!({
                "name": "Read only", "uri": "mongodb://localhost", "readOnly": true,
            }),
        )
        .await;
    let id = profile["value"]["id"].as_str().unwrap();
    for (channel, mut payload) in [
        ("collection:create", json!({})),
        ("collection:empty", json!({})),
        ("collection:paste", json!({ "documentsEjson": ["{}"], "onDuplicateId": "skip" })),
        ("collection:duplicate", json!({ "newName": "copy", "copyDocuments": true })),
        (
            "collection:validation",
            json!({ "validatorEjson": "", "validationLevel": "strict", "validationAction": "error" }),
        ),
        ("view:update", json!({ "viewOn": "source", "pipelineEjson": "[]" })),
        ("index:hidden", json!({ "name": "tag_1", "hidden": true })),
        ("database:empty", json!({})),
    ] {
        payload["connectionId"] = id.into();
        payload["database"] = "db".into();
        if channel != "database:empty" {
            payload["collection"] = "items".into();
        }
        let name = format!("mongog:conn:{channel}");
        let result = ipc.call(&name, payload.clone()).await;
        assert_eq!(result["error"]["category"], "ReadOnlyProtection", "{channel} {result}");
        payload["readOnly"] = false.into();
        assert_eq!(ipc.call(&name, payload).await["error"]["category"], "Unknown");
    }
    ipc.close().await;
}

#[tokio::test]
async fn collection_properties_empty_and_duplicate() {
    let Some(f) = Fixture::new(STANDALONE).await else { return };
    let server = &f.runtime.server;
    let ns = f.namespace("items");
    let db = server.client.database(&f.database);
    let info = || async {
        db.run_cursor_command(doc! { "listCollections":1, "filter": { "name": "items" } })
            .await
            .unwrap()
            .try_next()
            .await
            .unwrap()
            .unwrap()
    };
    for invalid in [r#"{"create":"other"}"#, "{invalid:1}", "[]"] {
        assert_eq!(maintenance::create(server, &ns, invalid, None).await.unwrap_err().category, Category::Validation);
    }
    let options = r#"{"collation":{"locale":"en","strength":2}}"#;
    maintenance::create(server, &ns, options, None).await.unwrap();
    assert_eq!(maintenance::create(server, &ns, options, None).await.unwrap_err().category, Category::Validation);
    assert!(info().await.get_document("options").unwrap().contains_key("collation"));
    f.seed("items", vec![doc! { "tag":"legacy" }]).await;
    db.run_command(doc! { "createIndexes": "items", "indexes": [
        { "name":"tag_1", "key":{"tag":1}, "unique":true },
        { "name":"time_1", "key":{"time":1}, "expireAfterSeconds":300 },
    ] })
    .await
    .unwrap();
    let validator = r#"{"valid":{"$exists":true}}"#;
    maintenance::set_validation(server, &ns, validator, "strict", "error").await.unwrap();
    let before = info().await;
    let indexes = admin::list_indexes(server, &ns).await.unwrap();
    let properties = maintenance::properties(server, &ns).await.unwrap();
    assert_eq!(properties["stats"]["documents"], 1);
    assert_eq!(properties["stats"]["indexes"], 3);
    assert!(properties["stats"]["dataSize"].as_i64().unwrap() > 0);
    for (target, copy) in [("full", true), ("structure", false)] {
        maintenance::duplicate(server, &ns, target, copy).await.unwrap();
        assert_eq!(maintenance::duplicate(server, &ns, target, copy).await.unwrap_err().category, Category::Validation);
        let other = f.namespace(target);
        assert_eq!(admin::list_indexes(server, &other).await.unwrap(), indexes);
        assert_eq!(f.all(target).await.len(), usize::from(copy));
        assert!(server.collection(&other).insert_one(doc! { "tag":"bad" }).await.is_err());
    }
    for hidden in [true, false] {
        maintenance::set_index_hidden(server, &ns, "tag_1", hidden).await.unwrap();
        let list = admin::list_indexes(server, &ns).await.unwrap();
        assert_eq!(list.as_array().unwrap().iter().find(|i| i["name"] == "tag_1").unwrap()["hidden"], hidden);
    }
    assert!(maintenance::set_index_hidden(server, &ns, "_id_", true).await.is_err());
    assert_eq!(maintenance::empty_collection(server, &ns).await.unwrap()["deletedCount"], 1);
    assert_eq!(info().await, before);
    assert_eq!(admin::list_indexes(server, &ns).await.unwrap(), indexes);
    assert!(f.all("items").await.is_empty());
    maintenance::set_validation(server, &ns, "", "strict", "error").await.unwrap();
    f.seed("items", vec![doc! { "tag":"allowed" }]).await;
    f.finish().await;
}

#[tokio::test]
async fn views_database_statistics_and_partial_failures() {
    let Some(f) = Fixture::new(STANDALONE).await else { return };
    let uri = std::env::var(STANDALONE).unwrap();
    let server = &crate::mongo::open_client(&uri, &doc! { "appName": &f.database }).await.unwrap();
    let db = server.client.database(&f.database);
    let first = f.namespace("first");
    let view = f.namespace("report");
    f.seed("first", vec![doc! { "n":1 }]).await;
    f.seed("second", vec![doc! { "n":2 }]).await;
    db.run_command(doc! { "createIndexes":"first","indexes":[{"key":{"n":1},"name":"n_1"}] }).await.unwrap();
    maintenance::create(server, &view, "", Some(("second", "[]"))).await.unwrap();
    maintenance::update_view(server, &view, "first", r#"[{"$limit":1}]"#).await.unwrap();
    let props = maintenance::properties(server, &view).await.unwrap();
    assert!(props.get("stats").is_none());
    let options: Value = serde_json::from_str(props["optionsEjson"].as_str().unwrap()).unwrap();
    assert_eq!(options["viewOn"], "first");
    assert!(options["pipeline"][0]["$limit"].is_object());
    assert!(maintenance::update_view(server, &view, "first", r#"[{"$out":"bad"}]"#).await.is_err());
    assert_eq!(maintenance::empty_collection(server, &view).await.unwrap_err().category, Category::Validation);
    let system = f.namespace("system.views");
    assert_eq!(maintenance::empty_collection(server, &system).await.unwrap_err().category, Category::Validation);
    assert!(maintenance::duplicate(server, &view, "copy", true).await.is_err());
    let stats = maintenance::database_stats(server, &f.database).await.unwrap();
    assert_eq!(stats["views"], 1);
    assert!(stats["indexes"].as_i64().unwrap() >= 3);
    for name in ["admin", "CONFIG", "local"] {
        assert_eq!(maintenance::empty_database(server, name).await.unwrap_err().category, Category::Validation);
    }
    // Scope the fail point to this test's dedicated client. Other suites share the server.
    let fail = |command: &'static str| {
        server.command(
            "admin",
            doc! {
                "configureFailPoint":"failCommand", "mode": { "times":1 },
                "data": { "failCommands":[command], "errorCode":13, "appName": &f.database },
            },
        )
    };
    fail("createIndexes").await.unwrap();
    let error = maintenance::duplicate(server, &first, "broken", true).await.unwrap_err();
    assert_eq!(error.category, Category::Authorization);
    assert!(!db.list_collection_names().await.unwrap().iter().any(|n| n == "broken" || n.starts_with("mongog_copy_")));
    fail("delete").await.unwrap();
    let result = maintenance::empty_database(server, &f.database).await.unwrap();
    assert_eq!(result["failedCount"], 1);
    assert_eq!(result["deletedCount"], 1);
    assert_eq!(result["results"].as_array().unwrap().len(), 2);
    assert_eq!(result["results"][0]["collection"], "first");
    assert_eq!(result["results"][0]["error"]["category"], "Authorization");
    assert_eq!(f.all("report").await.len(), 1);
    assert!(f.all("second").await.is_empty());
    f.finish().await;
}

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
    let stuck = fixture.runtime.execute(request("console.log('in'); while (true) {}", "r2")).await.unwrap();
    // Scripts start in no fixed order, so the second one waits for the loop of the first.
    let looping = |payload: &Value| payload["executionId"] == json!(stuck) && payload["event"]["type"] == "console";
    fixture.event(ENGINE_EVENT, looping).await;
    let waiting = fixture.runtime.execute(request("1", "r3")).await.unwrap();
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
    fixture.runtime.lock_job("a", JobKind::Transfer).unwrap();
    assert!(fixture.runtime.lock_job("b", JobKind::Export).is_err() && fixture.runtime.assert_writable().is_err());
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

fn audit_context() -> AuditContext {
    AuditContext {
        category: "data-transfer",
        action: "test",
        origin: "user",
        operation_class: "write",
        summary: "Test".into(),
        ..Default::default()
    }
}

#[tokio::test]
async fn collections_are_exported() {
    let Some(fixture) = Fixture::new(STANDALONE).await else { return };
    fixture.seed("items", vec![doc! { "_id": 1, "a": "x,y" }, doc! { "_id": 2, "b": { "c": true } }]).await;
    let directory = tempfile::tempdir().unwrap();
    let exports = export::Exports::new(fixture.expressions.clone(), fixture.audit.clone(), fixture.emit());
    let destination = directory.path().join("items.csv");
    let request = |filter: &str| export::Request {
        rows: export::Rows::Collection {
            namespace: fixture.namespace("items"),
            filter: filter.into(),
            sort: Some("{ _id: 1 }".into()),
            projection: None,
        },
        format: export::FileFormat::Csv,
        mode: crate::ejson::Mode::Relaxed,
        column_order: vec![],
        destination: destination.clone(),
    };
    let start = |filter| exports.start(fixture.runtime.clone(), &fixture.profile_id, request(filter), audit_context());
    let event = fixture.finished(export::PROGRESS_EVENT, &start("{}").unwrap()).await;
    assert_eq!((&event["status"], &event["processedRows"]), (&json!("completed"), &json!(2)));
    let text = std::fs::read_to_string(&destination).unwrap();
    assert_eq!(text, "\u{feff}_id,a,b.c\r\n1,\"x,y\",\r\n2,,true\r\n");
    let event = fixture.finished(export::PROGRESS_EVENT, &start("{ a: { $bad: 1 } }").unwrap()).await;
    assert_eq!(event["status"], "error");
    // A failed export leaves the previous file and nothing else behind.
    assert_eq!(std::fs::read_to_string(&destination).unwrap(), text);
    assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);
    let pending = start("{}").unwrap();
    fixture.supervisor.disconnect(&fixture.profile_id).await;
    let interrupted = fixture.finished(export::PROGRESS_EVENT, &pending).await;
    assert_eq!(interrupted["status"], "error");
    assert_eq!(std::fs::read_to_string(&destination).unwrap(), text);
    assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);
    fixture.connections.connect(&fixture.profile_id).await.unwrap();
    fixture.finish().await;
}

#[tokio::test]
async fn files_are_imported() {
    let Some(fixture) = Fixture::new(STANDALONE).await else { return };
    let id = fixture.profile_id.as_str();
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("items.csv");
    std::fs::write(&path, "_id,n\n1,1\n2,wrong\n3,3\n1,4\n").unwrap();
    let (expressions, audit) = (fixture.expressions.clone(), fixture.audit.clone());
    let transfers = transfer::Transfers::new(fixture.supervisor.clone(), expressions, audit, fixture.emit());
    let files = transfers.add_files(id, vec![path]).await.unwrap();
    assert!(!files.to_string().contains(&*directory.path().to_string_lossy()));
    let token = files[0]["token"].as_str().unwrap();
    let preview = transfers.preview_file(id, token, None, None).await.unwrap();
    assert_eq!(preview["suggestedMappings"][1]["type"], "string");
    let import = |mode: &str, policy: &str| {
        let dataset = json!({
            "fileToken": token, "targetDatabase": fixture.database, "targetCollection": "items",
            "mappings": [
                { "sourceColumn": "_id", "included": true, "targetField": "_id", "type": "int32" },
                { "sourceColumn": "n", "included": true, "targetField": "a.n", "type": "int32" },
            ],
            "emptyCellPolicy": "omit", "conflictMode": mode, "rowErrorPolicy": policy, "upsertFields": ["_id"],
        });
        transfers.start_import(id, vec![input(dataset)], audit_context()).unwrap()
    };

    let job = import("insert-skip", "skip");
    let event = fixture.finished(transfer::PROGRESS_EVENT, &job).await;
    assert_eq!(event["status"], "completed", "{event}");
    assert_eq!([&event["rowsRead"], &event["inserted"], &event["skipped"], &event["errors"]], [4, 2, 2, 1]);
    assert_eq!(event["hasErrorReport"], true);
    let report = transfers.error_report(&job).unwrap();
    let line = format!("items.csv,{}.items,,3,Validation,\"\"\"wrong\"\" is not an Int32.\"\r\n", fixture.database);
    assert!(report.ends_with(&line), "{report}");
    assert_eq!(fixture.all("items").await, [doc! { "_id": 1, "a": { "n": 1 } }, doc! { "_id": 3, "a": { "n": 3 } }]);

    let event = fixture.finished(transfer::PROGRESS_EVENT, &import("replace-upsert", "skip")).await;
    assert_eq!((&event["inserted"], &event["updated"], &event["errors"]), (&json!(0), &json!(1), &json!(1)));
    let event = fixture.finished(transfer::PROGRESS_EVENT, &import("insert-stop", "stop")).await;
    assert_eq!((&event["status"], &event["summary"]["errors"]), (&json!("failed"), &json!(1)));
    let pending = import("replace-upsert", "skip");
    fixture.supervisor.disconnect(id).await;
    let interrupted = fixture.finished(transfer::PROGRESS_EVENT, &pending).await;
    assert_eq!(interrupted["status"], "failed");
    fixture.connections.connect(id).await.unwrap();
    fixture.finish().await;
}

#[tokio::test]
async fn collections_are_copied_with_their_metadata() {
    let Some(fixture) = Fixture::new(STANDALONE).await else { return };
    let id = fixture.profile_id.as_str();
    fixture.seed("items", (0..1200).map(|n| doc! { "_id": n, "k": { "n": n }, "l": 5i64 }).collect()).await;
    let server = &fixture.runtime.server;
    let index = doc! { "createIndexes": "items", "indexes": [{ "key": { "k.n": 1 }, "name": "kn", "unique": true }] };
    server.command(&fixture.database, index).await.unwrap();
    let validator = doc! { "collMod": "items", "validator": { "l": { "$type": "long" } } };
    server.command(&fixture.database, validator).await.unwrap();
    let (expressions, audit) = (fixture.expressions.clone(), fixture.audit.clone());
    let transfers = transfer::Transfers::new(fixture.supervisor.clone(), expressions, audit, fixture.emit());
    let copy = |target: &str, filter: &str, mode: &str, key: &str| {
        let dataset = json!({
            "sourceDatabase": fixture.database, "sourceCollection": "items", "filterSource": filter,
            "targetDatabase": fixture.database, "targetCollection": target, "conflictMode": mode,
            "rowErrorPolicy": "stop", "upsertFields": [key],
            "metadata": {
                "collectionOptions": true, "validationRules": true, "indexes": true,
                "recreateConflictingIndexes": false, "replaceTargetValidator": false,
            },
        });
        transfers.start_copy(id, id, vec![input(dataset)], audit_context())
    };
    assert!(copy("items", "{}", "insert-stop", "_id").is_err());
    let event = fixture.finished(transfer::PROGRESS_EVENT, &copy("copy", "{}", "insert-stop", "_id").unwrap()).await;
    assert_eq!(event["status"], "completed", "{event}");
    assert_eq!(event["summary"]["datasets"][0]["inserted"], 1200);
    assert_eq!(fixture.all("copy").await, fixture.all("items").await);
    let indexes = server.collection(&fixture.namespace("copy")).list_index_names().await.unwrap();
    assert_eq!(indexes, ["_id_", "kn"]);
    let invalid = server.collection(&fixture.namespace("copy")).insert_one(doc! { "l": "text" }).await;
    assert!(invalid.is_err());

    // A dotted key matches the path, whatever else the parent holds.
    let changed = server.collection(&fixture.namespace("copy"));
    changed.update_one(doc! { "_id": 7 }, doc! { "$set": { "k.extra": 1, "l": 6i64 } }).await.unwrap();
    let job = copy("copy", "{ _id: 7 }", "merge-upsert", "k.n").unwrap();
    let event = fixture.finished(transfer::PROGRESS_EVENT, &job).await;
    assert_eq!((&event["status"], &event["updated"]), (&json!("completed"), &json!(1)), "{event}");
    let job = copy("other", "{}", "merge-upsert", "l").unwrap();
    let event = fixture.finished(transfer::PROGRESS_EVENT, &job).await;
    assert_eq!(event["message"], "No unique target index exactly matches: l.");
    fixture.finish().await;
}

#[tokio::test]
async fn databases_are_renamed_with_their_references() {
    let Some(mut fixture) = Fixture::new(STANDALONE).await else { return };
    fixture.seed("a", vec![doc! { "_id": 1 }]).await;
    fixture.seed("b", vec![doc! { "_id": 2 }]).await;
    let mut profile = fixture.db.profile(&fixture.profile_id).unwrap().unwrap();
    profile.default_database = Some(fixture.database.clone());
    fixture.db.save_profile(&profile).unwrap();
    let renames = rename::Renames::new(fixture.db.clone(), fixture.audit.clone(), fixture.emit());
    let (source, target) = (fixture.database.clone(), format!("{}_new", fixture.database));
    let start =
        || renames.start(fixture.runtime.clone(), &fixture.profile_id, &source, &target, audit_context()).unwrap();
    let event = fixture.finished(rename::PROGRESS_EVENT, &start()).await;
    assert_eq!((&event["status"], &event["movedCollections"]), (&json!("completed"), &json!(["a", "b"])), "{event}");
    let profile = fixture.db.profile(&fixture.profile_id).unwrap().unwrap();
    assert_eq!(profile.default_database.as_deref(), Some(target.as_str()));
    let event = fixture.finished(rename::PROGRESS_EVENT, &start()).await;
    assert_eq!((&event["status"], &event["error"]["category"]), (&json!("failed"), &json!("NotFound")), "{event}");
    fixture.database = target;
    fixture.finish().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn disconnect_interrupts_server_selection_and_queued_opens() {
    let Some(fixture) = Fixture::new(STANDALONE).await else { return };
    // A test socket that never answers the handshake.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let uri = format!("mongodb://{}/?serverSelectionTimeoutMS=10000", listener.local_addr().unwrap());
    let supervisor = &fixture.supervisor;
    let open = || {
        let supervisor = supervisor.clone();
        let uri = uri.clone();
        tokio::spawn(async move {
            supervisor.connect("pending", &uri, &doc! {}, supervisor.cancellation("pending")).await.is_err()
        })
    };
    let first = open();
    fixture.event(crate::supervisor::STATE_EVENT, |v| v["connectionId"] == "pending").await;
    let second = open();
    tokio::time::sleep(Duration::from_millis(50)).await;
    tokio::time::timeout(Duration::from_secs(2), async {
        supervisor.disconnect("pending").await;
        assert!(first.await.unwrap() && second.await.unwrap());
    })
    .await
    .unwrap();
    assert!(!supervisor.is_connected("pending"));
    fixture.finish().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn disconnect_ends_busy_script_and_change_stream_without_reopening() {
    let Some(fixture) = Fixture::new(REPLICA_SET).await else { return };
    fixture.seed("items", vec![doc! { "_id": 1 }]).await;
    let stream = fixture
        .runtime
        .start_stream(&input(json!({
            "database": fixture.database, "collection": "items", "tabId": "tab",
            "pipelineEjson": "[]", "fullDocument": "updateLookup",
        })))
        .await
        .unwrap();
    let request = json!({
        "database": fixture.database, "source": "console.log('entered'); while (true) {}",
        "mode": "query", "tabId": "tab", "runId": "busy", "pageSize": 2,
    });
    fixture.runtime.execute(request.clone()).await.unwrap();
    fixture.event(ENGINE_EVENT, |v| v["event"]["type"] == "console").await;
    let generation = fixture.supervisor.cancellation(&fixture.profile_id);
    tokio::time::timeout(Duration::from_secs(2), fixture.supervisor.disconnect(&fixture.profile_id)).await.unwrap();
    assert!(fixture.runtime.execute(request).await.is_err());
    assert!(fixture.connections.connect_current(&fixture.profile_id, generation).await.is_err());
    assert!(!fixture.supervisor.is_connected(&fixture.profile_id));
    assert!(fixture.runtime.poll_stream(stream["streamId"].as_str().unwrap(), 1).await.is_err());
    // Fixture teardown drops its temporary database through a fresh connection.
    fixture.connections.connect(&fixture.profile_id).await.unwrap();
    fixture.finish().await;
}

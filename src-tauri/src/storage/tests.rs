use serde_json::json;
use tempfile::TempDir;

use super::*;

struct Fixture {
    db: Option<Database>,
    dir: TempDir,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let db = Some(Database::open(&dir.path().join("mongog.db")).unwrap());
        Self { db, dir }
    }

    /// Close, run `sql` against the raw file, and reopen.
    fn reopen_after(&mut self, sql: &str) {
        self.db = None;
        let path = self.dir.path().join("mongog.db");
        Connection::open(&path).unwrap().execute_batch(sql).unwrap();
        self.db = Some(Database::open(&path).unwrap());
    }
}

impl std::ops::Deref for Fixture {
    type Target = Database;
    fn deref(&self) -> &Database {
        self.db.as_ref().unwrap()
    }
}

fn profile(id: &str, name: &str) -> ConnectionProfile {
    ConnectionProfile {
        id: id.into(),
        group_id: None,
        name: name.into(),
        color: None,
        uri_redacted: "mongodb://localhost:27017".into(),
        default_database: Some("source".into()),
        read_only: false,
        options: ConnectionOptions { connect_timeout_ms: Some(5000), ..Default::default() },
        has_secret: false,
        created_at: 1,
        updated_at: 1,
    }
}

fn query_item(name: &str, folder: Value) -> Value {
    json!({
        "name": name, "type": "query", "folderId": folder, "connectionId": "c1",
        "database": "source", "collection": "items", "tags": ["read"],
        "payload": { "type": "query", "source": "db.items.find({})", "language": "typescript", "mode": "query" },
    })
}

fn audit(id: &str, started: i64, class: &str) -> Map<String, Value> {
    let entry = json!({
        "id": id, "startedAt": started, "connectionId": "gone", "connectionName": "Production",
        "database": "sales", "collection": "orders", "category": "documents", "action": "documents.find",
        "origin": "user", "operationClass": class, "summary": format!("Find {id}"),
        "detail": { "filter": "{ status: \"open\" }" },
    });
    entry.as_object().unwrap().clone()
}

#[test]
fn creates_schema_with_expected_pragmas() {
    let f = Fixture::new();
    let db = f.lock();
    let pragma = |name: &str| db.pragma_query_value(None, name, |row| row.get::<_, i64>(0)).unwrap();
    assert_eq!((pragma("user_version"), pragma("synchronous"), pragma("foreign_keys")), (4, 1, 1));
    let mode: String = db.pragma_query_value(None, "journal_mode", |row| row.get(0)).unwrap();
    assert_eq!(mode, "wal");
    let legacy: i64 =
        db.query_row("SELECT COUNT(*) FROM sqlite_master WHERE name = 'saved_scripts'", [], |row| row.get(0)).unwrap();
    assert_eq!(legacy, 0);
}

#[test]
fn rejects_a_corrupt_file() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("bad.db");
    std::fs::write(&path, "not-a-sqlite-db, but long enough to be read as a header").unwrap();
    assert_eq!(Database::open(&path).err().unwrap().category, crate::error::Category::LocalPersistence);
}

#[test]
fn stores_groups_profiles_and_secrets() {
    let f = Fixture::new();
    let group = ConnectionGroup { id: "g1".into(), name: "Prod".into(), collapsed: true, sort_order: 0, created_at: 1 };
    f.save_group(&group).unwrap();
    assert_eq!(f.groups().unwrap(), [group]);
    let mut p = profile("p1", "Local");
    p.group_id = Some("g1".into());
    f.save_profile(&p).unwrap();
    p.name = "Renamed".into();
    f.save_profile(&p).unwrap();
    assert_eq!(f.profile("p1").unwrap(), Some(p));
    f.remove_group("g1").unwrap();
    assert_eq!(f.profile("p1").unwrap().unwrap().group_id, None);
    f.save_secret_blob("k", b"one").unwrap();
    f.save_secret_blob("k", b"two").unwrap();
    assert_eq!(f.secret_blob("k").unwrap().unwrap(), b"two");
    f.remove_secret_blob("k").unwrap();
    assert_eq!(f.secret_blob("k").unwrap(), None);
}

#[test]
fn searches_and_prunes_history() {
    let f = Fixture::new();
    f.save_profile(&profile("c1", "Conn")).unwrap();
    for (id, at, script) in [("h1", 1000, "db.findOne()"), ("h2", 2000, "db.insertOne({})")] {
        f.add_history(&json!({
            "id": id, "executedAt": at, "connectionId": "c1", "database": "test", "script": script,
            "durationMs": 5, "status": "success", "favourite": id == "h2",
        }))
        .unwrap();
    }
    let ids = |query| -> Vec<String> {
        f.search_history(&query).unwrap().iter().map(|e| e["id"].as_str().unwrap().into()).collect()
    };
    assert_eq!(ids(json!({ "text": "findOne" })), ["h1"]);
    assert_eq!(ids(json!({ "favouritesOnly": true })), ["h2"]);
    f.toggle_history_favourite("h1").unwrap();
    assert_eq!(ids(json!({ "favouritesOnly": true })), ["h2", "h1"]);
    assert_eq!(f.prune_history(1500.0).unwrap(), 1);
}

#[test]
fn saves_workspace_and_settings() {
    let f = Fixture::new();
    assert_eq!(f.workspace().unwrap(), None);
    f.save_workspace(&json!({ "version": 1, "tabs": [] })).unwrap();
    assert_eq!(f.workspace().unwrap().unwrap()["version"], 1);
    assert_eq!(f.app_settings(), Value::Null);
    f.set_setting("app", r#"{"theme":"light"}"#).unwrap();
    assert_eq!(f.app_settings()["theme"], "light");
}

#[test]
fn pages_filters_summarizes_and_prunes_audit() {
    let f = Fixture::new();
    f.begin_audit(&audit("a1", 1000, "read")).unwrap();
    f.finish_audit(
        "a1",
        1025,
        &FinishAudit { status: "success", duration_ms: Some(25.0), result_count: Some(12), ..Default::default() },
    )
    .unwrap();
    f.begin_audit(&audit("a2", 2000, "write")).unwrap();
    f.finish_audit(
        "a2",
        2100,
        &FinishAudit { status: "error", duration_ms: Some(100.0), affected_count: Some(0), ..Default::default() },
    )
    .unwrap();
    let hit = f.list_audit(&json!({ "text": "a1", "database": "sales", "fromTs": 1 }), 10, 0).unwrap();
    assert_eq!(hit["total"], 1);
    assert_eq!(hit["entries"][0]["detail"], json!({ "filter": "{ status: \"open\" }" }));
    let summary = f.audit_summary(&json!({ "text": "Find", "database": "sales" }), "day").unwrap();
    assert_eq!(summary["averageDurationMs"], 62.5);
    assert_eq!((&summary["reads"], &summary["writes"], &summary["errors"]), (&json!(1), &json!(1), &json!(1)));
    assert_eq!(summary["timeline"], json!([{ "bucketStart": 0, "count": 2, "errors": 1 }]));
    assert_eq!(f.prune_audit(1, 1, 2000).unwrap(), 1);
    assert_eq!(f.list_audit(&Value::Null, 10, 0).unwrap()["entries"][0]["id"], "a2");
    f.begin_audit(&audit("a3", 8000, "read")).unwrap();
    assert_eq!(f.mark_running_audits_interrupted(8120).unwrap(), 1);
    assert_eq!(f.list_audit(&json!({ "status": "interrupted" }), 10, 0).unwrap()["entries"][0]["durationMs"], 120.0);
}

#[test]
fn backfills_audit_from_history_with_a_durable_connection_name() {
    let mut f = Fixture::new();
    f.save_profile(&profile("c1", "Legacy Cluster")).unwrap();
    f.add_history(&json!({
        "id": "q", "executedAt": 5000, "connectionId": "c1", "database": "reports",
        "script": "db.orders.find({})", "durationMs": 17, "status": "success", "returnedCount": 3,
    }))
    .unwrap();
    f.reopen_after("DROP TABLE operation_audit; DELETE FROM _migrations WHERE version = 3; PRAGMA user_version = 2;");
    f.remove_profile("c1").unwrap();
    let page = f.list_audit(&json!({ "action": "query.execute" }), 10, 0).unwrap();
    let entry = &page["entries"][0];
    assert_eq!(entry["connectionName"], "Legacy Cluster");
    assert_eq!(entry["resultCount"], 3);
    assert_eq!(entry["detail"]["source"], "db.orders.find({})");
}

#[test]
fn renames_database_references_but_not_history() {
    let f = Fixture::new();
    f.save_profile(&profile("c1", "Conn")).unwrap();
    f.save_item(&query_item("Inventory", Value::Null)).unwrap();
    f.begin_audit(&audit("a1", 10, "read")).unwrap();
    f.rename_database_context("c1", "source", "target").unwrap();
    assert_eq!(f.saved_library().unwrap()["items"][0]["database"], "target");
    assert_eq!(f.profile("c1").unwrap().unwrap().default_database.as_deref(), Some("target"));
    assert_eq!(f.list_audit(&Value::Null, 10, 0).unwrap()["entries"][0]["database"], "sales");
}

#[test]
fn moves_and_deletes_nested_folders() {
    let f = Fixture::new();
    f.save_profile(&profile("c1", "One")).unwrap();
    f.save_profile(&profile("c2", "Two")).unwrap();
    let make = |name: &str, parent: &Value| {
        f.create_saved_folder(&json!({ "name": name, "connectionId": "c1", "parentId": parent })).unwrap()
    };
    let root = make("Queries", &Value::Null);
    let child = make("Reports", &root["id"]);
    let leaf = make("Daily", &child["id"]);
    let item = f.save_item(&query_item("Active", leaf["id"].clone())).unwrap();
    assert!(
        f.create_saved_folder(&json!({ "name": "QUERIES", "connectionId": "c1", "parentId": null }))
            .unwrap_err()
            .message
            .contains("already exists")
    );
    let error = f
        .update_saved_folder(
            &json!({ "id": root["id"], "name": "Queries", "connectionId": "c1", "parentId": leaf["id"] }),
        )
        .unwrap_err();
    assert!(error.message.contains("descendant"));
    f.update_saved_folder(&json!({ "id": root["id"], "name": "Moved", "connectionId": "c2", "parentId": null }))
        .unwrap();
    let library = f.saved_library().unwrap();
    assert!(library["folders"].as_array().unwrap().iter().all(|folder| folder["connectionId"] == "c2"));
    assert_eq!(library["items"][0]["connectionId"], "c2");
    f.remove_profile("c2").unwrap();
    assert_eq!(f.saved_library().unwrap()["items"][0]["connectionId"], Value::Null);
    let removed = f.delete_saved_folder(root["id"].as_str().unwrap()).unwrap();
    assert_eq!(removed["deletedFolderIds"].as_array().unwrap().len(), 3);
    assert_eq!(removed["deletedItemIds"], json!([item["id"]]));
    assert_eq!(f.saved_library().unwrap(), json!({ "folders": [], "items": [] }));
}

#[test]
fn migrates_flat_saved_scripts() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("mongog.db");
    Connection::open(&path)
        .unwrap()
        .execute_batch(
            r#"CREATE TABLE connection_profiles (id TEXT PRIMARY KEY);
            CREATE TABLE saved_scripts (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, folder TEXT,
              tags_json TEXT NOT NULL DEFAULT '[]', connection_id TEXT, database_name TEXT, content TEXT NOT NULL,
              language TEXT NOT NULL DEFAULT 'javascript', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
            CREATE TABLE _migrations (version INTEGER PRIMARY KEY NOT NULL, applied_at INTEGER NOT NULL);
            INSERT INTO _migrations VALUES (1, 1);
            INSERT INTO saved_scripts VALUES
              ('legacy-1', 'Legacy find', 'Reports', '["legacy"]', NULL, 'test', 'db.users.find({})', 'javascript', 10, 20);
            PRAGMA user_version = 1;"#,
        )
        .unwrap();
    let library = Database::open(&path).unwrap().saved_library().unwrap();
    assert_eq!(library["folders"][0]["name"], "Reports");
    assert_eq!(library["items"][0]["id"], "legacy-1");
    assert_eq!(library["items"][0]["tags"], json!(["legacy"]));
    assert_eq!(library["items"][0]["payload"]["source"], "db.users.find({})");
}

#[test]
fn notes_upgrade_preserves_v3_folders_items_and_indexes() {
    let mut f = Fixture::new();
    f.reopen_after(&format!(
        "DROP TABLE saved_items; {}
         DELETE FROM _migrations WHERE version = 4;
         PRAGMA user_version = 3;
         INSERT INTO saved_folders VALUES ('root','Root',NULL,NULL,1,2), ('nested','Nested',NULL,'root',3,4);
         INSERT INTO saved_items SELECT kind, kind, kind, 'nested', NULL, 'db', 'col', '[\"tag\"]',
           json_object('type',kind,'value',kind), 10, 20
           FROM (SELECT 'query' kind UNION ALL SELECT 'documents' UNION ALL SELECT 'tab');
         CREATE TABLE expected_items AS SELECT * FROM saved_items;
         CREATE TABLE expected_folders AS SELECT * FROM saved_folders;",
        include_str!("v2.sql")
    ));
    {
        let db = f.lock();
        for table in ["items", "folders"] {
            let sql = format!("SELECT * FROM saved_{table} EXCEPT SELECT * FROM expected_{table}");
            let reverse = format!("SELECT * FROM expected_{table} EXCEPT SELECT * FROM saved_{table}");
            for query in [sql, reverse] {
                assert!(!db.prepare(&query).unwrap().exists([]).unwrap());
            }
        }
        let indexes: i64 = db.query_row(
            "SELECT COUNT(*) FROM pragma_index_list('saved_items') WHERE name IN ('idx_saved_items_type','idx_saved_items_connection')",
            [], |row| row.get(0)
        ).unwrap();
        assert_eq!(indexes, 2);
        assert!(!db.prepare("PRAGMA foreign_key_check").unwrap().exists([]).unwrap());
    }
    let mut note = f
        .save_item(&json!({
            "name":"Draft", "type":"note", "folderId":"nested", "connectionId":null,
            "tags":[], "payload":{"type":"note","text":"first"}
        }))
        .unwrap();
    note["payload"]["text"] = json!("second");
    f.save_item(&note).unwrap();
    f.reopen_after("");
    let items = f.saved_library().unwrap()["items"].as_array().unwrap().clone();
    assert_eq!(items.len(), 4);
    assert!(items.iter().any(|item| item["id"] == note["id"] && item["payload"] == note["payload"]));
}

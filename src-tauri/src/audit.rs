//! Activity log: one entry per user-visible operation. Logging never blocks or
//! fails the operation it describes; problems surface as "health".
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde_json::{Map, Value, json};

use crate::error::{AppError, Category, Result};
use crate::redaction::{
    contains_known_secret_material, redact_text, redact_value, value_contains_known_secret_material,
};
use crate::settings::normalize_settings;
use crate::storage::{Database, FinishAudit};
use crate::util::{new_id, now_ms, truncate_utf8};

const MAX_DETAIL_BYTES: usize = 32 * 1024;
const REDACTED: &str = "[redacted: credential material detected]";

#[derive(Debug, Default, Clone)]
pub struct AuditContext {
    pub correlation_id: Option<String>,
    pub connection_id: Option<String>,
    pub connection_name: Option<String>,
    pub database: Option<String>,
    pub collection: Option<String>,
    pub category: &'static str,
    pub action: &'static str,
    pub origin: &'static str,
    pub operation_class: &'static str,
    pub summary: String,
    pub detail: Option<Value>,
}

impl AuditContext {
    pub fn new(category: &'static str, action: &'static str, class: &'static str, summary: impl Into<String>) -> Self {
        // What the interface does by itself is of the class "background" too.
        let origin = if class == "background" { "background" } else { "user" };
        Self { category, action, origin, operation_class: class, summary: summary.into(), ..Default::default() }
    }

    pub fn detail(mut self, detail: Value) -> Self {
        self.detail = Some(detail);
        self
    }
}

/// An operation that finishes through later events (query, export, transfer, rename).
struct Active {
    id: String,
    started_at: i64,
    connection_id: Option<String>,
    write: bool,
    result_count: i64,
    affected_count: i64,
    error: Option<(String, String)>,
}

#[derive(Default)]
struct State {
    active: HashMap<String, Active>,
    health_message: Option<String>,
    changes_since_prune: u32,
}

type Emitter = Box<dyn Fn(Value) + Send + Sync>;

pub struct AuditService {
    db: Arc<Database>,
    emit: Emitter,
    state: Mutex<State>,
}

impl AuditService {
    /// `emit` receives `AuditChangedEvent` values.
    pub fn new(db: Arc<Database>, emit: impl Fn(Value) + Send + Sync + 'static) -> Self {
        let service = Self { db, emit: Box::new(emit), state: Mutex::default() };
        service.attempt(|| {
            service.db.mark_running_audits_interrupted(now_ms())?;
            service.prune()
        });
        service
    }

    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn begin(&self, context: &AuditContext) -> Option<String> {
        let id = new_id();
        let connection_name = context.connection_name.clone().unwrap_or_else(|| match &context.connection_id {
            Some(id) => {
                self.db.profile(id).ok().flatten().map_or_else(|| "Deleted connection".into(), |profile| profile.name)
            }
            None => "Temporary connection".into(),
        });
        let mut entry = Map::new();
        let mut set = |key: &str, value: Option<Value>| {
            if let Some(value) = value {
                entry.insert(key.into(), value);
            }
        };
        let stored = |text: &Option<String>| text.as_deref().map(|text| stored_text(text, 255).into());
        set("id", Some(id.clone().into()));
        set("startedAt", Some(now_ms().into()));
        set("correlationId", context.correlation_id.clone().map(Into::into));
        set("connectionId", context.connection_id.clone().map(Into::into));
        set("connectionName", Some(stored_text(&connection_name, 200).into()));
        set("database", stored(&context.database));
        set("collection", stored(&context.collection));
        set("category", Some(context.category.into()));
        set("action", Some(context.action.into()));
        set("origin", Some(context.origin.into()));
        set("operationClass", Some(context.operation_class.into()));
        set("summary", Some(stored_text(&context.summary, 500).into()));
        set("detail", context.detail.as_ref().map(sanitize_detail));
        let ok = self.attempt(|| {
            self.db.begin_audit(&entry)?;
            (self.emit)(json!({ "kind": "created", "entryId": id }));
            let due = {
                let mut state = self.state();
                state.changes_since_prune += 1;
                let due = state.changes_since_prune >= 100;
                if due {
                    state.changes_since_prune = 0;
                }
                due
            };
            if due { self.prune() } else { Ok(0) }
        });
        ok.then_some(id)
    }

    pub fn finish(&self, id: Option<&str>, started_at: i64, mut update: FinishAudit) {
        let Some(id) = id else { return };
        let completed_at = now_ms();
        update.duration_ms.get_or_insert((completed_at - started_at) as f64);
        update.error_message = update.error_message.map(|message| error_text(&message));
        self.attempt(|| {
            self.db.finish_audit(id, completed_at, &update)?;
            (self.emit)(json!({ "kind": "updated", "entryId": id }));
            Ok(0)
        });
    }

    /// Record `operation` from start to end. `summarize` adds result counts.
    pub async fn run<T>(
        &self,
        context: AuditContext,
        operation: impl Future<Output = Result<T>>,
        summarize: impl FnOnce(&T) -> FinishAudit,
    ) -> Result<T> {
        let started_at = now_ms();
        let id = self.begin(&context);
        let result = operation.await;
        let update = match &result {
            Ok(value) => {
                let mut update = summarize(value);
                if update.status.is_empty() {
                    update.status = "success";
                }
                update
            }
            Err(error) => failure(error),
        };
        self.finish(id.as_deref(), started_at, update);
        result
    }

    /// Start an entry that ends through `finish_job` or an engine event.
    pub fn begin_job(&self, correlation_id: &str, context: AuditContext) {
        let started_at = now_ms();
        let context = AuditContext { correlation_id: Some(correlation_id.into()), ..context };
        let Some(id) = self.begin(&context) else { return };
        self.state().active.insert(
            correlation_id.into(),
            Active {
                id,
                started_at,
                write: context.operation_class == "write",
                connection_id: context.connection_id,
                result_count: 0,
                affected_count: 0,
                error: None,
            },
        );
    }

    pub fn finish_job(&self, correlation_id: &str, update: FinishAudit) {
        let active = self.state().active.remove(correlation_id);
        if let Some(active) = active {
            self.finish(Some(&active.id), active.started_at, update);
        }
    }

    pub fn fail_job(&self, correlation_id: &str, error: &AppError) {
        self.finish_job(correlation_id, FinishAudit { status: "error", ..failure(error) });
    }

    pub fn cancel_query(&self, correlation_id: &str) {
        let Some((write, results, affected)) = self
            .state()
            .active
            .get(correlation_id)
            .map(|active| (active.write, active.result_count, active.affected_count))
        else {
            return;
        };
        self.finish_job(
            correlation_id,
            FinishAudit {
                status: "cancelled",
                operation_class: Some(if write { "write" } else { "read" }),
                result_count: Some(results),
                affected_count: Some(affected),
                error_category: Some("Cancellation".into()),
                error_message: Some("Query cancelled by user.".into()),
                ..Default::default()
            },
        );
    }

    /// The connection's runtime went away: nothing else will end these entries.
    pub fn interrupt_connection(&self, connection_id: &str, message: &str) {
        let ids: Vec<String> = self
            .state()
            .active
            .iter()
            .filter(|(_, active)| active.connection_id.as_deref() == Some(connection_id))
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            self.finish_job(
                &id,
                FinishAudit {
                    status: "interrupted",
                    error_category: Some("UtilityProcessCrash".into()),
                    error_message: Some(message.into()),
                    ..Default::default()
                },
            );
        }
    }

    pub fn engine_event(&self, run_id: &str, event: &Value) {
        let mut state = self.state();
        let Some(active) = state.active.get_mut(run_id) else { return };
        match event["type"].as_str() {
            Some("result") => {
                let result = &event["result"];
                if result["kind"] == "documents" {
                    active.result_count += result["documents"].as_array().map_or(0, |docs| docs.len() as i64);
                } else if result["kind"] == "write" {
                    active.write = true;
                    active.affected_count += ["insertedCount", "modifiedCount", "deletedCount", "upsertedCount"]
                        .iter()
                        .filter_map(|key| result[*key].as_i64())
                        .sum::<i64>();
                }
            }
            Some("statement-error") => {
                let text = |key: &str| event["error"][key].as_str().unwrap_or_default().to_owned();
                active.error = Some((text("category"), text("message")));
            }
            Some("execution-finished") => {
                let (error_category, error_message) = active.error.take().unzip();
                let update = FinishAudit {
                    status: match event["status"].as_str() {
                        Some("completed") => "success",
                        Some("cancelled") => "cancelled",
                        _ => "error",
                    },
                    duration_ms: event["durationMs"].as_f64(),
                    operation_class: Some(if active.write { "write" } else { "read" }),
                    error_category,
                    error_message,
                    result_count: Some(active.result_count),
                    affected_count: Some(active.affected_count),
                };
                drop(state);
                self.finish_job(run_id, update);
            }
            _ => {}
        }
    }

    pub fn summary(&self, filter: &Value, bucket: &str) -> Result<Value> {
        let mut summary = self.db.audit_summary(filter, bucket)?;
        summary["health"] = match &self.state().health_message {
            Some(message) => json!({ "healthy": false, "message": message }),
            None => json!({ "healthy": true }),
        };
        Ok(summary)
    }

    pub fn delete_entry(&self, id: &str) -> Result<usize> {
        let count = self.db.remove_audit(id)?;
        if count > 0 {
            (self.emit)(json!({ "kind": "deleted", "entryId": id }));
        }
        Ok(count)
    }

    pub fn clear(&self, filter: &Value) -> Result<usize> {
        let count = self.db.clear_audit(filter)?;
        (self.emit)(json!({ "kind": "cleared" }));
        Ok(count)
    }

    fn prune(&self) -> Result<usize> {
        let audit = &normalize_settings(&self.db.app_settings())["audit"];
        self.db.prune_audit(
            audit["retentionDays"].as_i64().unwrap_or(90),
            audit["maxEntries"].as_i64().unwrap_or(50_000),
            now_ms(),
        )
    }

    pub fn prune_safely(&self) {
        self.attempt(|| self.prune());
    }

    /// Run a log write; a failure only changes the reported health.
    fn attempt(&self, operation: impl FnOnce() -> Result<usize>) -> bool {
        let message = operation().err().map(|error| error_text(&error.message));
        let ok = message.is_none();
        let changed = {
            let mut state = self.state();
            let changed = !ok || state.health_message.is_some();
            state.health_message = message;
            changed
        };
        if changed {
            (self.emit)(json!({ "kind": "health" }));
        }
        ok
    }
}

fn failure(error: &AppError) -> FinishAudit {
    FinishAudit {
        status: if error.category == Category::Cancellation { "cancelled" } else { "error" },
        error_category: Some(category_name(error.category)),
        error_message: Some(error.message.clone()),
        ..Default::default()
    }
}

pub fn category_name(category: Category) -> String {
    format!("{category:?}")
}

fn error_text(message: &str) -> String {
    redact_text(message).chars().take(2_000).collect()
}

fn stored_text(text: &str, max: usize) -> String {
    if contains_known_secret_material(text) {
        return REDACTED.into();
    }
    redact_text(text).chars().take(max).collect()
}

fn sanitize_detail(detail: &Value) -> Value {
    if value_contains_known_secret_material(detail) {
        return json!({ "value": REDACTED });
    }
    let redacted = redact_value(detail);
    let text = redacted.to_string();
    if text.len() <= MAX_DETAIL_BYTES {
        return redacted;
    }
    json!({
        "preview": truncate_utf8(&text, MAX_DETAIL_BYTES - 300),
        "truncated": true,
        "originalBytes": text.len(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn service() -> (tempfile::TempDir, Arc<Database>, AuditService) {
        let dir = tempfile::tempdir().unwrap();
        let db = Arc::new(Database::open(&dir.path().join("a.db")).unwrap());
        let service = AuditService::new(db.clone(), |_| ());
        (dir, db, service)
    }

    fn query() -> AuditContext {
        AuditContext {
            category: "query",
            action: "query.execute",
            origin: "user",
            operation_class: "read",
            summary: "Execute".into(),
            detail: Some(json!({ "source": "mongodb://u:p@h/db" })),
            connection_id: Some("c1".into()),
            ..Default::default()
        }
    }

    #[test]
    fn follows_a_query_and_never_stores_credentials() {
        let (_dir, db, service) = service();
        service.begin_job("run-1", query());
        service.engine_event(
            "run-1",
            &json!({ "type": "result", "result": { "kind": "write", "op": "update", "modifiedCount": 3 } }),
        );
        service
            .engine_event("run-1", &json!({ "type": "execution-finished", "status": "completed", "durationMs": 7.5 }));
        let entry = &db.list_audit(&Value::Null, 10, 0).unwrap()["entries"][0];
        assert_eq!(entry["status"], "success");
        assert_eq!(entry["operationClass"], "write");
        assert_eq!(entry["affectedCount"], 3);
        assert_eq!(entry["durationMs"], 7.5);
        assert_eq!(entry["connectionName"], "Deleted connection");
        assert_eq!(entry["detail"], json!({ "value": REDACTED }));
    }

    #[test]
    fn interrupts_only_the_lost_connection() {
        let (_dir, db, service) = service();
        service.begin_job("run-1", query());
        service.begin_job("run-2", AuditContext { connection_id: Some("c2".into()), ..query() });
        service.interrupt_connection("c1", "gone");
        assert_eq!(db.list_audit(&json!({ "status": "interrupted" }), 10, 0).unwrap()["total"], 1);
        assert_eq!(db.list_audit(&json!({ "status": "running" }), 10, 0).unwrap()["total"], 1);
    }
}

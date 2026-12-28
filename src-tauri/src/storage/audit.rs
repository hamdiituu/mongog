use rusqlite::{Row, params};
use serde_json::{Map, Value, json};

use super::{Database, Persist, Where, row_to_json};
use crate::error::Result;

#[derive(Debug, Default, Clone)]
pub struct FinishAudit {
    pub status: &'static str,
    pub duration_ms: Option<f64>,
    pub operation_class: Option<&'static str>,
    pub error_category: Option<String>,
    pub error_message: Option<String>,
    pub result_count: Option<i64>,
    pub affected_count: Option<i64>,
}

const COLUMNS: [(&str, &str); 18] = [
    ("id", "id"),
    ("correlationId", "correlation_id"),
    ("startedAt", "started_at"),
    ("completedAt", "completed_at"),
    ("durationMs", "duration_ms"),
    ("connectionId", "connection_id"),
    ("connectionName", "connection_name"),
    ("database", "database_name"),
    ("collection", "collection_name"),
    ("category", "category"),
    ("action", "action"),
    ("origin", "origin"),
    ("operationClass", "operation_class"),
    ("status", "status"),
    ("summary", "summary"),
    ("errorCategory", "error_category"),
    ("errorMessage", "error_message"),
    ("resultCount", "result_count"),
];

fn entry(row: &Row) -> rusqlite::Result<Value> {
    let mut out = row_to_json(row, &COLUMNS, &[])?;
    if let Some(count) = row.get::<_, Option<i64>>("affected_count")? {
        out.insert("affectedCount".into(), count.into());
    }
    if let Some(text) = row.get::<_, Option<String>>("detail_json")? {
        match serde_json::from_str::<Value>(&text) {
            Ok(detail @ Value::Object(_)) => out.insert("detail".into(), detail),
            Ok(_) => None,
            Err(_) => out.insert("detail".into(), json!({ "value": "[unreadable audit detail]" })),
        };
    }
    Ok(out.into())
}

/// `filter` is a validated `AuditFilter` (or null for everything).
fn build_where(filter: &Value) -> Where {
    let mut out = Where::default();
    if let Some(text) = filter["text"].as_str().map(str::trim).filter(|text| !text.is_empty()) {
        out.and(
            "?1 IS NOT NULL AND (summary LIKE ?1 OR action LIKE ?1 OR connection_name LIKE ?1 \
             OR database_name LIKE ?1 OR collection_name LIKE ?1 OR detail_json LIKE ?1)",
            format!("%{text}%"),
        );
    }
    for (key, column) in [
        ("connectionId", "connection_id"),
        ("database", "database_name"),
        ("collection", "collection_name"),
        ("category", "category"),
        ("action", "action"),
        ("origin", "origin"),
        ("status", "status"),
    ] {
        if let Some(value) = filter[key].as_str().filter(|value| !value.is_empty()) {
            out.and(format!("{column} = ?"), value.to_owned());
        }
    }
    if let Some(from) = filter["fromTs"].as_f64() {
        out.and("started_at >= ?", from);
    }
    if let Some(to) = filter["toTs"].as_f64() {
        out.and("started_at <= ?", to);
    }
    out
}

impl Database {
    /// `entry` holds the `AuditLogEntry` fields known at the start.
    pub fn begin_audit(&self, entry: &Map<String, Value>) -> Result<()> {
        let text = |key: &str| entry.get(key).and_then(Value::as_str);
        self.lock()
            .execute(
                "INSERT INTO operation_audit
                   (id, correlation_id, started_at, connection_id, connection_name, database_name,
                    collection_name, category, action, origin, operation_class, status, summary, detail_json)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)",
                params![
                    text("id"),
                    text("correlationId"),
                    entry.get("startedAt").and_then(Value::as_i64),
                    text("connectionId"),
                    text("connectionName"),
                    text("database"),
                    text("collection"),
                    text("category"),
                    text("action"),
                    text("origin"),
                    text("operationClass"),
                    text("summary"),
                    entry.get("detail").map(Value::to_string),
                ],
            )
            .persist("begin audit entry")?;
        Ok(())
    }

    pub fn finish_audit(&self, id: &str, completed_at: i64, update: &FinishAudit) -> Result<()> {
        self.lock()
            .execute(
                "UPDATE operation_audit SET
                   completed_at = ?, duration_ms = ?, status = ?,
                   operation_class = COALESCE(?, operation_class),
                   error_category = ?, error_message = ?, result_count = ?, affected_count = ?
                 WHERE id = ?",
                params![
                    completed_at,
                    update.duration_ms,
                    update.status,
                    update.operation_class,
                    update.error_category,
                    update.error_message,
                    update.result_count,
                    update.affected_count,
                    id,
                ],
            )
            .persist("finish audit entry")?;
        Ok(())
    }

    pub fn mark_running_audits_interrupted(&self, now: i64) -> Result<usize> {
        self.lock()
            .execute(
                "UPDATE operation_audit
                 SET status = 'interrupted', completed_at = ?1, duration_ms = MAX(0, ?1 - started_at)
                 WHERE status = 'running'",
                [now],
            )
            .persist("recover audit entries")
    }

    pub fn list_audit(&self, filter: &Value, limit: i64, offset: i64) -> Result<Value> {
        let built = build_where(filter);
        let (limit, offset) = (limit.clamp(1, 500), offset.max(0));
        let mut page = built.params();
        page.extend([&limit as &dyn rusqlite::ToSql, &offset]);
        let run = || -> rusqlite::Result<Value> {
            let db = self.lock();
            let entries: Vec<Value> = db
                .prepare(&format!(
                    "SELECT * FROM operation_audit {} ORDER BY started_at DESC LIMIT ? OFFSET ?",
                    built.sql()
                ))?
                .query_map(page.as_slice(), entry)?
                .collect::<Result<_, _>>()?;
            let total: i64 = db.query_row(
                &format!("SELECT COUNT(*) FROM operation_audit {}", built.sql()),
                built.params().as_slice(),
                |row| row.get(0),
            )?;
            Ok(json!({ "entries": entries, "total": total, "limit": limit, "offset": offset }))
        };
        run().persist("list audit entries")
    }

    pub fn audit_summary(&self, filter: &Value, bucket: &str) -> Result<Value> {
        let built = build_where(filter);
        let (sql, params) = (built.sql(), built.params());
        let bucket_ms: i64 = if bucket == "hour" { 3_600_000 } else { 86_400_000 };
        let run = || -> rusqlite::Result<Value> {
            let db = self.lock();
            let mut out = db.query_row(
                &format!(
                    "SELECT COUNT(*) AS total,
                       COALESCE(SUM(operation_class = 'read'), 0) AS reads,
                       COALESCE(SUM(operation_class = 'write'), 0) AS writes,
                       COALESCE(SUM(operation_class = 'connection'), 0) AS connections,
                       COALESCE(SUM(status IN ('error','interrupted')), 0) AS errors,
                       COALESCE(AVG(duration_ms), 0) AS average
                     FROM operation_audit {sql}"
                ),
                params.as_slice(),
                |row| {
                    let columns = [
                        ("total", "total"),
                        ("reads", "reads"),
                        ("writes", "writes"),
                        ("connections", "connections"),
                        ("errors", "errors"),
                        ("averageDurationMs", "average"),
                    ];
                    row_to_json(row, &columns, &[])
                },
            )?;
            let mut grouped = |key: &str, query: String, columns: &[(&str, &str)]| -> rusqlite::Result<()> {
                let rows: Vec<Value> = db
                    .prepare(&query)?
                    .query_map(params.as_slice(), |row| row_to_json(row, columns, &[]).map(Value::Object))?
                    .collect::<Result<_, _>>()?;
                out.insert(key.into(), rows.into());
                Ok(())
            };
            grouped(
                "byCategory",
                format!(
                    "SELECT category AS key, COUNT(*) AS count FROM operation_audit {sql}
                     GROUP BY category ORDER BY count DESC"
                ),
                &[("key", "key"), ("count", "count")],
            )?;
            grouped(
                "byConnection",
                format!(
                    "SELECT connection_id, connection_name, COUNT(*) AS count FROM operation_audit {sql}
                     GROUP BY connection_id, connection_name ORDER BY count DESC LIMIT 20"
                ),
                &[("connectionId", "connection_id"), ("connectionName", "connection_name"), ("count", "count")],
            )?;
            grouped(
                "timeline",
                format!(
                    "SELECT * FROM (
                       SELECT CAST(started_at / {bucket_ms} AS INTEGER) * {bucket_ms} AS bucket_start,
                              COUNT(*) AS count, SUM(status IN ('error','interrupted')) AS errors
                       FROM operation_audit {sql}
                       GROUP BY bucket_start ORDER BY bucket_start DESC LIMIT 90
                     ) ORDER BY bucket_start ASC"
                ),
                &[("bucketStart", "bucket_start"), ("count", "count"), ("errors", "errors")],
            )?;
            Ok(out.into())
        };
        run().persist("summarize audit entries")
    }

    pub fn remove_audit(&self, id: &str) -> Result<usize> {
        self.lock().execute("DELETE FROM operation_audit WHERE id = ?", [id]).persist("delete audit entry")
    }

    pub fn clear_audit(&self, filter: &Value) -> Result<usize> {
        let built = build_where(filter);
        self.lock()
            .execute(&format!("DELETE FROM operation_audit {}", built.sql()), built.params().as_slice())
            .persist("clear audit entries")
    }

    pub fn prune_audit(&self, retention_days: i64, max_entries: i64, now: i64) -> Result<usize> {
        let db = self.lock();
        let run = || -> rusqlite::Result<usize> {
            let old =
                db.execute("DELETE FROM operation_audit WHERE started_at < ?", [now - retention_days * 86_400_000])?;
            let overflow = db.execute(
                "DELETE FROM operation_audit WHERE id IN (
                   SELECT id FROM operation_audit ORDER BY started_at DESC LIMIT -1 OFFSET ?
                 )",
                [max_entries],
            )?;
            Ok(old + overflow)
        };
        run().persist("prune audit entries")
    }
}

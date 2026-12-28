use rusqlite::{Row, params};
use serde_json::Value;

use super::{Database, Persist, Where, row_to_json};
use crate::error::Result;

const COLUMNS: [(&str, &str); 11] = [
    ("id", "id"),
    ("executedAt", "executed_at"),
    ("connectionId", "connection_id"),
    ("database", "database"),
    ("script", "script"),
    ("selection", "selection"),
    ("durationMs", "duration_ms"),
    ("status", "status"),
    ("returnedCount", "returned_count"),
    ("modifiedCount", "modified_count"),
    ("favourite", "favourite"),
];

fn entry(row: &Row) -> rusqlite::Result<Value> {
    let mut out = row_to_json(row, &COLUMNS, &[])?;
    out.insert("favourite".into(), row.get::<_, bool>("favourite")?.into());
    Ok(out.into())
}

impl Database {
    /// `entry` is a validated `QueryHistoryEntry`.
    pub fn add_history(&self, entry: &Value) -> Result<()> {
        self.lock()
            .execute(
                "INSERT INTO query_history
                   (id, executed_at, connection_id, database, script, selection, duration_ms, status,
                    returned_count, modified_count, favourite)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                params![
                    entry["id"].as_str(),
                    entry["executedAt"].as_f64(),
                    entry["connectionId"].as_str(),
                    entry["database"].as_str(),
                    entry["script"].as_str(),
                    entry["selection"].as_str(),
                    entry["durationMs"].as_f64(),
                    entry["status"].as_str(),
                    entry["returnedCount"].as_f64(),
                    entry["modifiedCount"].as_f64(),
                    entry["favourite"].as_bool().unwrap_or(false),
                ],
            )
            .persist("insert history")?;
        Ok(())
    }

    /// `query` is a validated `HistoryQuery`.
    pub fn search_history(&self, query: &Value) -> Result<Vec<Value>> {
        let mut filter = Where::default();
        if let Some(text) = query["text"].as_str().filter(|text| !text.is_empty()) {
            filter.and("script LIKE ?", format!("%{text}%"));
        }
        for (key, column) in [("connectionId", "connection_id"), ("database", "database")] {
            if let Some(value) = query[key].as_str().filter(|value| !value.is_empty()) {
                filter.and(format!("{column} = ?"), value.to_owned());
            }
        }
        if let Some(from) = query["fromTs"].as_f64() {
            filter.and("executed_at >= ?", from);
        }
        if let Some(to) = query["toTs"].as_f64() {
            filter.and("executed_at <= ?", to);
        }
        if query["favouritesOnly"] == true {
            filter.and("favourite = ?", 1);
        }
        let sql = format!("SELECT * FROM query_history {} ORDER BY executed_at DESC LIMIT ? OFFSET ?", filter.sql());
        let (limit, offset) =
            (query["limit"].as_i64().unwrap_or(100).min(1000), query["offset"].as_i64().unwrap_or(0));
        let mut params = filter.params();
        params.extend([&limit as &dyn rusqlite::ToSql, &offset]);
        self.lock()
            .prepare(&sql)
            .and_then(|mut statement| statement.query_map(params.as_slice(), entry)?.collect())
            .persist("search history")
    }

    pub fn toggle_history_favourite(&self, id: &str) -> Result<()> {
        self.lock()
            .execute("UPDATE query_history SET favourite = 1 - favourite WHERE id = ?", [id])
            .persist("toggle favourite")?;
        Ok(())
    }

    pub fn remove_history(&self, id: &str) -> Result<()> {
        self.lock().execute("DELETE FROM query_history WHERE id = ?", [id]).persist("delete history")?;
        Ok(())
    }

    pub fn prune_history(&self, before_ts: f64) -> Result<usize> {
        self.lock()
            .execute("DELETE FROM query_history WHERE executed_at < ?", [before_ts])
            .persist("prune history")
    }
}

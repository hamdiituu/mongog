//! Local SQLite persistence: profiles, secrets blobs, history, audit, saved
//! library, workspace and settings.
mod audit;
mod history;
mod migrations;
mod profiles;
mod saved;

use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use rusqlite::types::ValueRef;
use rusqlite::{Connection, OptionalExtension, Row, ToSql, params};
use serde_json::{Map, Value};

use crate::error::{AppError, Result};
use crate::util::now_ms;

pub use audit::FinishAudit;
pub use profiles::{ConnectionGroup, ConnectionOptions, ConnectionProfile, TlsOptions};

/// Shorthand for tagging a SQLite failure with what was being attempted.
trait Persist<T> {
    fn persist(self, action: &str) -> Result<T>;
}

impl<T> Persist<T> for rusqlite::Result<T> {
    fn persist(self, action: &str) -> Result<T> {
        self.map_err(|error| AppError::persistence(action, error))
    }
}

pub struct Database {
    connection: Mutex<Connection>,
}

impl Database {
    pub fn open(path: &Path) -> Result<Self> {
        Self::try_open(path).persist("open database")
    }

    fn try_open(path: &Path) -> rusqlite::Result<Self> {
        let mut connection = Connection::open(path)?;
        connection.pragma_update(None, "journal_mode", "WAL")?;
        connection.pragma_update(None, "synchronous", "NORMAL")?;
        connection.pragma_update(None, "foreign_keys", "ON")?;
        connection.busy_timeout(std::time::Duration::from_secs(5))?;
        migrations::migrate_up(&mut connection)?;
        Ok(Self { connection: Mutex::new(connection) })
    }

    fn lock(&self) -> MutexGuard<'_, Connection> {
        self.connection.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    // Settings ---------------------------------------------------------------

    pub fn setting(&self, key: &str) -> Result<Option<String>> {
        self.lock()
            .query_row("SELECT value FROM settings WHERE key = ?", [key], |row| row.get(0))
            .optional()
            .persist("read setting")
    }

    pub fn set_setting(&self, key: &str, value: &str) -> Result<()> {
        self.lock()
            .execute(
                "INSERT INTO settings (key, value) VALUES (?, ?)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                [key, value],
            )
            .persist("save setting")?;
        Ok(())
    }

    /// Stored application settings, or null when absent or unreadable.
    pub fn app_settings(&self) -> Value {
        self.setting("app")
            .ok()
            .flatten()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or(Value::Null)
    }

    // Workspace --------------------------------------------------------------

    pub fn workspace(&self) -> Result<Option<Value>> {
        let text: Option<String> = self
            .lock()
            .query_row("SELECT state FROM workspace_state WHERE id = 'default'", [], |row| row.get(0))
            .optional()
            .persist("read workspace")?;
        Ok(text.and_then(|text| serde_json::from_str(&text).ok()))
    }

    pub fn save_workspace(&self, state: &Value) -> Result<()> {
        self.lock()
            .execute(
                "INSERT INTO workspace_state (id, state, version) VALUES ('default', ?, ?)
                 ON CONFLICT(id) DO UPDATE SET state = excluded.state, version = excluded.version",
                params![state.to_string(), state["version"].as_i64().unwrap_or(1)],
            )
            .persist("save workspace")?;
        Ok(())
    }

    // Secret blobs (always encrypted by the vault) -----------------------------

    pub fn secret_blob(&self, key: &str) -> Result<Option<Vec<u8>>> {
        self.lock()
            .query_row("SELECT blob FROM secrets WHERE key = ?", [key], |row| row.get(0))
            .optional()
            .persist("read secret")
    }

    pub fn save_secret_blob(&self, key: &str, blob: &[u8]) -> Result<()> {
        let now = now_ms();
        self.lock()
            .execute(
                "INSERT INTO secrets (key, blob, created_at, updated_at) VALUES (?, ?, ?, ?)
                 ON CONFLICT(key) DO UPDATE SET blob = excluded.blob, updated_at = excluded.updated_at",
                params![key, blob, now, now],
            )
            .persist("store secret")?;
        Ok(())
    }

    pub fn remove_secret_blob(&self, key: &str) -> Result<()> {
        self.lock().execute("DELETE FROM secrets WHERE key = ?", [key]).persist("delete secret")?;
        Ok(())
    }

    // Shared helpers -----------------------------------------------------------

    /// Apply a completed database rename to saved items and the profile default.
    pub fn rename_database_context(&self, connection_id: &str, old: &str, new: &str) -> Result<()> {
        let mut db = self.lock();
        let now = now_ms();
        let run = |db: &mut Connection| -> rusqlite::Result<()> {
            let tx = db.transaction()?;
            tx.execute(
                "UPDATE saved_items SET database_name = ?, updated_at = ?
                 WHERE connection_id = ? AND database_name = ?",
                params![new, now, connection_id, old],
            )?;
            tx.execute(
                "UPDATE connection_profiles SET default_database = ?, updated_at = ?
                 WHERE id = ? AND default_database = ?",
                params![new, now, connection_id, old],
            )?;
            tx.commit()
        };
        run(&mut db).persist("rename saved database references")
    }
}

/// Read a row as a JSON object: `columns` pairs JSON keys with column names.
/// NULL columns are written as null for keys in `nullable`, and left out otherwise.
fn row_to_json(row: &Row, columns: &[(&str, &str)], nullable: &[&str]) -> rusqlite::Result<Map<String, Value>> {
    let mut out = Map::new();
    for (key, column) in columns {
        let value = match row.get_ref(*column)? {
            ValueRef::Null if nullable.contains(key) => Value::Null,
            ValueRef::Null => continue,
            ValueRef::Integer(n) => n.into(),
            ValueRef::Real(n) => n.into(),
            ValueRef::Text(bytes) | ValueRef::Blob(bytes) => String::from_utf8_lossy(bytes).into(),
        };
        out.insert((*key).into(), value);
    }
    Ok(out)
}

/// `WHERE` clause builder for optional filters.
#[derive(Default)]
struct Where {
    clauses: Vec<String>,
    params: Vec<Box<dyn ToSql>>,
}

impl Where {
    fn and(&mut self, clause: impl Into<String>, param: impl ToSql + 'static) {
        self.clauses.push(clause.into());
        self.params.push(Box::new(param));
    }

    fn sql(&self) -> String {
        if self.clauses.is_empty() { String::new() } else { format!("WHERE {}", self.clauses.join(" AND ")) }
    }

    fn params(&self) -> Vec<&dyn ToSql> {
        self.params.iter().map(AsRef::as_ref).collect()
    }
}

#[cfg(test)]
mod tests;

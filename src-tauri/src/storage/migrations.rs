//! Append-only schema migrations. The schema is identical to the Electron
//! build so an existing `mongog.db` opens unchanged.
use std::collections::HashMap;

use rusqlite::{Connection, OptionalExtension, Result, Transaction, params};
use serde_json::json;

use crate::redaction::{contains_known_secret_material, redact_text};
use crate::util::{new_id, now_ms, truncate_utf8};

type Migration = fn(&Transaction) -> Result<()>;

const MIGRATIONS: [(i64, Migration); 4] = [
    (1, |tx| tx.execute_batch(include_str!("v1.sql"))),
    (2, saved_library),
    (3, operation_audit),
    (4, |tx| tx.execute_batch(include_str!("v4.sql"))),
];

pub fn migrate_up(db: &mut Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS _migrations (
           version    INTEGER PRIMARY KEY NOT NULL,
           applied_at INTEGER NOT NULL
         );",
    )?;
    let current: i64 = db.pragma_query_value(None, "user_version", |row| row.get(0))?;
    for (version, up) in MIGRATIONS {
        if version <= current {
            continue;
        }
        let tx = db.transaction()?;
        up(&tx)?;
        tx.execute(
            "INSERT OR IGNORE INTO _migrations (version, applied_at) VALUES (?, ?)",
            params![version, now_ms()],
        )?;
        tx.pragma_update(None, "user_version", version)?;
        tx.commit()?;
    }
    Ok(())
}

fn table_exists(tx: &Transaction, name: &str) -> Result<bool> {
    tx.query_row("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", [name], |_| Ok(()))
        .optional()
        .map(|row| row.is_some())
}

/// v2: hierarchical folders and typed items replace flat `saved_scripts`.
fn saved_library(tx: &Transaction) -> Result<()> {
    tx.execute_batch(include_str!("v2.sql"))?;
    if !table_exists(tx, "saved_scripts")? {
        return Ok(());
    }
    let mut folders: HashMap<(Option<String>, String), String> = HashMap::new();
    let mut statement = tx.prepare(
        "SELECT id, name, folder, tags_json, connection_id, database_name, content, language,
                created_at, updated_at
         FROM saved_scripts ORDER BY created_at ASC",
    )?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        let connection: Option<String> = row.get(4)?;
        let (created, updated): (i64, i64) = (row.get(8)?, row.get(9)?);
        let mut folder_id = None;
        if let Some(folder) = row.get::<_, Option<String>>(2)?.filter(|name| !name.is_empty()) {
            let key = (connection.clone(), folder);
            if !folders.contains_key(&key) {
                let id = new_id();
                tx.execute(
                    "INSERT INTO saved_folders (id, name, connection_id, parent_id, created_at, updated_at)
                     VALUES (?, ?, ?, NULL, ?, ?)",
                    params![id, key.1, connection, created, updated],
                )?;
                folders.insert(key.clone(), id);
            }
            folder_id = folders.get(&key).cloned();
        }
        let payload = json!({
            "type": "query",
            "source": row.get::<_, String>(6)?,
            "language": row.get::<_, String>(7)?,
            "mode": "query",
        });
        tx.execute(
            "INSERT INTO saved_items
               (id, name, item_type, folder_id, connection_id, database_name, collection_name,
                tags_json, payload_json, created_at, updated_at)
             VALUES (?, ?, 'query', ?, ?, ?, NULL, ?, ?, ?, ?)",
            params![
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                folder_id,
                connection,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, String>(3)?,
                payload.to_string(),
                created,
                updated,
            ],
        )?;
    }
    drop(rows);
    drop(statement);
    tx.execute_batch("DROP TABLE saved_scripts")
}

/// v3: persistent audit log, backfilled from query history.
fn operation_audit(tx: &Transaction) -> Result<()> {
    const MAX_SOURCE_BYTES: usize = 32 * 1024;
    tx.execute_batch(include_str!("v3.sql"))?;
    if !table_exists(tx, "query_history")? {
        return Ok(());
    }
    let mut statement = tx.prepare(
        "SELECT h.id, h.script, h.selection, h.status, h.executed_at, h.duration_ms, h.connection_id,
                p.name, h.database, h.returned_count, h.modified_count
         FROM query_history h LEFT JOIN connection_profiles p ON p.id = h.connection_id
         ORDER BY h.executed_at ASC",
    )?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        let script: String = row.get(1)?;
        let selection: Option<String> = row.get(2)?;
        let secret =
            contains_known_secret_material(&script) || selection.as_deref().is_some_and(contains_known_secret_material);
        let clean = |text: &str| redact_text(truncate_utf8(text, MAX_SOURCE_BYTES));
        let mut detail = json!({
            "source": if secret { "[redacted: credential material detected]".into() } else { clean(&script) },
        });
        if let Some(selection) = selection.filter(|text| !secret && !text.is_empty()) {
            detail["selection"] = clean(&selection).into();
        }
        let status: String = row.get(3)?;
        let started: i64 = row.get(4)?;
        let duration: f64 = row.get(5)?;
        tx.execute(
            "INSERT OR IGNORE INTO operation_audit
               (id, started_at, completed_at, duration_ms, connection_id, connection_name,
                database_name, category, action, origin, operation_class, status, summary,
                detail_json, result_count, affected_count)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'query', 'query.execute', 'user', 'read', ?, 'Legacy query history', ?, ?, ?)",
            params![
                format!("legacy-history:{}", row.get::<_, String>(0)?),
                started,
                started + duration as i64,
                duration,
                row.get::<_, String>(6)?,
                row.get::<_, Option<String>>(7)?.unwrap_or_else(|| "Deleted connection".into()),
                row.get::<_, String>(8)?,
                if ["success", "cancelled"].contains(&status.as_str()) { status.as_str() } else { "error" },
                detail.to_string(),
                row.get::<_, Option<i64>>(9)?,
                row.get::<_, Option<i64>>(10)?,
            ],
        )?;
    }
    Ok(())
}

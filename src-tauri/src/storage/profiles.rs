use rusqlite::{OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};

use super::{Database, Persist};
use crate::error::Result;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionGroup {
    pub id: String,
    pub name: String,
    pub collapsed: bool,
    pub sort_order: i64,
    pub created_at: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TlsOptions {
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_invalid_certificates: Option<bool>,
}

/// Non-secret driver options. Passwords and keys live in the vault only.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ConnectionOptions {
    #[serde(rename = "connectTimeoutMS", skip_serializing_if = "Option::is_none")]
    pub connect_timeout_ms: Option<u64>,
    #[serde(rename = "serverSelectionTimeoutMS", skip_serializing_if = "Option::is_none")]
    pub server_selection_timeout_ms: Option<u64>,
    #[serde(rename = "socketTimeoutMS", skip_serializing_if = "Option::is_none")]
    pub socket_timeout_ms: Option<u64>,
    #[serde(rename = "timeoutMS", skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_pool_size: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_pool_size: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_preference: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_reads: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_writes: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub direct_connection: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_mechanism: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tls: Option<TlsOptions>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionProfile {
    pub id: String,
    pub group_id: Option<String>,
    pub name: String,
    pub color: Option<String>,
    /// Contains no userinfo; enforced when the profile is saved.
    pub uri_redacted: String,
    pub default_database: Option<String>,
    pub read_only: bool,
    pub options: ConnectionOptions,
    pub has_secret: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

const PROFILE_COLUMNS: &str = "id, group_id, name, color, uri_redacted, default_database, read_only, \
                               has_secret, options_json, created_at, updated_at";

fn profile(row: &Row) -> rusqlite::Result<ConnectionProfile> {
    let options: String = row.get(8)?;
    Ok(ConnectionProfile {
        id: row.get(0)?,
        group_id: row.get(1)?,
        name: row.get(2)?,
        color: row.get(3)?,
        uri_redacted: row.get(4)?,
        default_database: row.get(5)?,
        read_only: row.get(6)?,
        has_secret: row.get(7)?,
        options: serde_json::from_str(&options)
            .map_err(|e| rusqlite::Error::FromSqlConversionFailure(8, rusqlite::types::Type::Text, e.into()))?,
        created_at: row.get(9)?,
        updated_at: row.get(10)?,
    })
}

fn group(row: &Row) -> rusqlite::Result<ConnectionGroup> {
    Ok(ConnectionGroup {
        id: row.get(0)?,
        name: row.get(1)?,
        collapsed: row.get(2)?,
        sort_order: row.get(3)?,
        created_at: row.get(4)?,
    })
}

impl Database {
    pub fn profiles(&self) -> Result<Vec<ConnectionProfile>> {
        let db = self.lock();
        db.prepare(&format!("SELECT {PROFILE_COLUMNS} FROM connection_profiles ORDER BY name ASC"))
            .and_then(|mut statement| statement.query_map([], profile)?.collect())
            .persist("list profiles")
    }

    pub fn profile(&self, id: &str) -> Result<Option<ConnectionProfile>> {
        self.lock()
            .query_row(
                &format!("SELECT {PROFILE_COLUMNS} FROM connection_profiles WHERE id = ?"),
                [id],
                profile,
            )
            .optional()
            .persist("read profile")
    }

    /// Insert the profile, or replace everything but `created_at` when it exists.
    pub fn save_profile(&self, p: &ConnectionProfile) -> Result<()> {
        let options = serde_json::to_string(&p.options).map_err(|e| {
            crate::error::AppError::persistence("save profile", e)
        })?;
        self.lock()
            .execute(
                &format!(
                    "INSERT INTO connection_profiles ({PROFILE_COLUMNS})
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT(id) DO UPDATE SET
                       group_id = excluded.group_id, name = excluded.name, color = excluded.color,
                       uri_redacted = excluded.uri_redacted, default_database = excluded.default_database,
                       read_only = excluded.read_only, has_secret = excluded.has_secret,
                       options_json = excluded.options_json, updated_at = excluded.updated_at"
                ),
                params![
                    p.id,
                    p.group_id,
                    p.name,
                    p.color,
                    p.uri_redacted,
                    p.default_database,
                    p.read_only,
                    p.has_secret,
                    options,
                    p.created_at,
                    p.updated_at,
                ],
            )
            .persist("save profile")?;
        Ok(())
    }

    pub fn remove_profile(&self, id: &str) -> Result<()> {
        self.lock().execute("DELETE FROM connection_profiles WHERE id = ?", [id]).persist("delete profile")?;
        Ok(())
    }

    pub fn groups(&self) -> Result<Vec<ConnectionGroup>> {
        let db = self.lock();
        db.prepare(
            "SELECT id, name, collapsed, sort_order, created_at FROM connection_groups
             ORDER BY sort_order ASC, name ASC",
        )
        .and_then(|mut statement| statement.query_map([], group)?.collect())
        .persist("list groups")
    }

    pub fn save_group(&self, g: &ConnectionGroup) -> Result<()> {
        self.lock()
            .execute(
                "INSERT INTO connection_groups (id, name, collapsed, sort_order, created_at)
                 VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET
                   name = excluded.name, collapsed = excluded.collapsed, sort_order = excluded.sort_order",
                params![g.id, g.name, g.collapsed, g.sort_order, g.created_at],
            )
            .persist("save group")?;
        Ok(())
    }

    pub fn remove_group(&self, id: &str) -> Result<()> {
        self.lock().execute("DELETE FROM connection_groups WHERE id = ?", [id]).persist("delete group")?;
        Ok(())
    }
}

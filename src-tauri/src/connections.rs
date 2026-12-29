//! Connection profiles and groups, their secrets, and connecting with them.
use std::sync::Arc;
use std::time::{Duration, Instant};

use mongodb::bson::{Document, doc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::error::{AppError, Category, Result};
use crate::mongo::{open_client, percent_encode, server_version, within};
use crate::redaction::{assert_uri_has_no_credentials, redact_text};
use crate::storage::{ConnectionGroup, ConnectionOptions, ConnectionProfile, Database};
use crate::supervisor::Supervisor;
use crate::util::{new_id, now_ms};
use crate::vault::SecretVault;

const TEST_TIMEOUT_MS: u64 = 15_000;

/// Never leaves the backend and is stored only encrypted.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Secret {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uri_override: Option<String>,
    /// Cloud keys and passphrases the connection form accepts.
    #[serde(flatten)]
    pub other: serde_json::Map<String, Value>,
}

#[derive(Deserialize)]
#[serde(tag = "mode", rename_all = "lowercase")]
pub enum SecretAction {
    Preserve,
    Clear,
    Replace { secret: Secret },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    pub name: String,
    pub group_id: Option<String>,
    pub uri: String,
    pub default_database: Option<String>,
    pub read_only: bool,
    pub color: Option<String>,
    pub options: ConnectionOptions,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftRequest {
    pub profile_id: Option<String>,
    pub draft: Draft,
    pub secret_action: SecretAction,
}

/// Fields to change; a missing field keeps its value and an inner `None` clears it.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProfileUpdate {
    pub name: Option<String>,
    #[serde(deserialize_with = "present")]
    pub group_id: Option<Option<String>>,
    pub uri: Option<String>,
    #[serde(deserialize_with = "present")]
    pub default_database: Option<Option<String>>,
    pub read_only: Option<bool>,
    pub options: Option<ConnectionOptions>,
    #[serde(deserialize_with = "present")]
    pub color: Option<Option<String>>,
    #[serde(deserialize_with = "present")]
    pub secret: Option<Option<Secret>>,
}

fn present<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(value: D) -> Result<Option<T>, D::Error> {
    T::deserialize(value).map(Some)
}

pub struct Connections {
    db: Arc<Database>,
    vault: SecretVault,
    supervisor: Arc<Supervisor>,
}

impl Connections {
    pub fn new(db: Arc<Database>, vault: SecretVault, supervisor: Arc<Supervisor>) -> Self {
        Self { db, vault, supervisor }
    }

    pub fn create_group(&self, name: &str) -> Result<ConnectionGroup> {
        let group = ConnectionGroup {
            id: new_id(),
            name: name.into(),
            collapsed: false,
            sort_order: self.db.groups()?.len() as i64,
            created_at: now_ms(),
        };
        self.db.save_group(&group)?;
        Ok(group)
    }

    pub fn update_group(&self, id: &str, name: &str, collapsed: bool, sort_order: i64) -> Result<()> {
        let existing = self.db.groups()?.into_iter().find(|group| group.id == id);
        let existing = existing.ok_or_else(|| AppError::not_found(format!("Group not found: {id}")))?;
        self.db.save_group(&ConnectionGroup { name: name.into(), collapsed, sort_order, ..existing })
    }

    pub fn profile(&self, id: &str) -> Result<ConnectionProfile> {
        self.db.profile(id)?.ok_or_else(|| AppError::not_found(format!("Connection profile not found: {id}")))
    }

    pub fn create_profile(&self, update: ProfileUpdate) -> Result<ConnectionProfile> {
        let now = now_ms();
        self.save(
            ConnectionProfile {
                id: new_id(),
                group_id: None,
                name: String::new(),
                color: None,
                uri_redacted: String::new(),
                default_database: None,
                read_only: false,
                options: ConnectionOptions::default(),
                has_secret: false,
                created_at: now,
                updated_at: now,
            },
            update,
        )
    }

    pub fn update_profile(&self, id: &str, update: ProfileUpdate) -> Result<ConnectionProfile> {
        self.save(self.profile(id)?, update)
    }

    fn save(&self, existing: ConnectionProfile, update: ProfileUpdate) -> Result<ConnectionProfile> {
        if let Some(uri) = &update.uri {
            assert_uri_has_no_credentials(uri).map_err(|message| AppError::new(Category::Unknown, message))?;
        }
        let key = secret_key(&existing.id);
        let mut profile = ConnectionProfile {
            name: update.name.unwrap_or(existing.name),
            group_id: update.group_id.unwrap_or(existing.group_id),
            color: update.color.unwrap_or(existing.color),
            uri_redacted: update.uri.map_or(existing.uri_redacted, |uri| redact_text(&uri)),
            default_database: update.default_database.unwrap_or(existing.default_database),
            read_only: update.read_only.unwrap_or(existing.read_only),
            options: update.options.unwrap_or(existing.options),
            updated_at: now_ms(),
            ..existing
        };
        let Some(secret) = update.secret else {
            self.db.save_profile(&profile)?;
            return Ok(profile);
        };
        let previous = self.db.secret_blob(&key)?;
        let secret = secret.filter(|secret| *secret != Secret::default());
        profile.has_secret = secret.is_some();
        match &secret {
            Some(secret) => self.vault.set(&key, &json!(secret).to_string())?,
            None => self.vault.clear(&key)?,
        }
        self.db.save_profile(&profile).inspect_err(|_| {
            // Put the old secret back so that it still fits the stored profile.
            let _ = match &previous {
                Some(blob) => self.db.save_secret_blob(&key, blob),
                None => self.vault.clear(&key),
            };
        })?;
        Ok(profile)
    }

    pub async fn delete_profile(&self, id: &str) -> Result<()> {
        self.supervisor.disconnect(id).await;
        self.vault.clear(&secret_key(id))?;
        self.db.remove_profile(id)
    }

    fn stored_secret(&self, profile_id: &str) -> Result<Secret> {
        let Some(text) = self.vault.get(&secret_key(profile_id))? else { return Ok(Secret::default()) };
        serde_json::from_str(&text).map_err(|_| {
            AppError::new(
                Category::SecureStorageFailure,
                "Stored connection secret is invalid and must be entered again.",
            )
        })
    }

    pub async fn connect(&self, id: &str) -> Result<()> {
        self.connect_current(id, self.supervisor.cancellation(id)).await
    }

    pub async fn connect_current(&self, id: &str, generation: tokio::sync::watch::Receiver<()>) -> Result<()> {
        let profile = self.profile(id)?;
        let secret = if profile.has_secret { self.stored_secret(id)? } else { Secret::default() };
        let uri = with_credentials(&profile.uri_redacted, &profile.options, secret);
        self.supervisor.connect(id, &uri, &driver_options(&profile.options), generation).await.map(|_| ())
    }

    pub fn state(&self, id: &str) -> Value {
        match self.supervisor.get(id) {
            Ok(runtime) => json!({
                "status": "connected", "pid": std::process::id(),
                "serverVersion": runtime.version, "connectedAt": runtime.connected_at,
            }),
            Err(_) => json!({ "status": "disconnected" }),
        }
    }

    pub fn connected_ids(&self) -> Result<Vec<String>> {
        let ids = self.db.profiles()?.into_iter().map(|profile| profile.id);
        Ok(ids.filter(|id| self.supervisor.is_connected(id)).collect())
    }

    /// Check a draft without touching the profile or its open connection.
    pub async fn test_draft(&self, request: &DraftRequest) -> Value {
        match self.draft_uri(request) {
            Ok(uri) => test_connection(&uri, &request.draft.options).await,
            Err(error) => json!({ "ok": false, "error": error.redacted() }),
        }
    }

    fn draft_uri(&self, request: &DraftRequest) -> Result<String> {
        let draft = &request.draft;
        assert_uri_has_no_credentials(&draft.uri).map_err(|message| AppError::new(Category::Unknown, message))?;
        let secret = match (&request.secret_action, &request.profile_id) {
            (SecretAction::Replace { secret }, _) => secret.clone(),
            (_, None) => {
                return Err(AppError::validation("A new connection must provide an explicit credential state."));
            }
            (SecretAction::Preserve, Some(id)) => {
                self.profile(id)?;
                self.stored_secret(id)?
            }
            (SecretAction::Clear, Some(_)) => Secret::default(),
        };
        Ok(with_credentials(&draft.uri, &draft.options, secret))
    }

    /// Store a draft that has passed its test.
    pub fn save_draft(&self, request: DraftRequest) -> Result<ConnectionProfile> {
        let draft = request.draft;
        let update = ProfileUpdate {
            name: Some(draft.name),
            group_id: Some(draft.group_id),
            uri: Some(draft.uri),
            default_database: Some(draft.default_database),
            read_only: Some(draft.read_only),
            options: Some(draft.options),
            color: Some(draft.color),
            secret: match request.secret_action {
                SecretAction::Preserve => None,
                SecretAction::Clear => Some(None),
                SecretAction::Replace { secret } => Some(Some(secret)),
            },
        };
        match request.profile_id {
            Some(id) => self.update_profile(&id, update),
            None => self.create_profile(update),
        }
    }
}

pub async fn test_connection(uri: &str, options: &ConnectionOptions) -> Value {
    let test = async {
        let started = Instant::now();
        let opened = open_client(uri, &driver_options(options)).await?;
        let admin = opened.client.database("admin");
        let hello = within(Some(TEST_TIMEOUT_MS), admin.run_command(doc! { "hello": 1 })).await;
        let round_trip = started.elapsed();
        let version = server_version(&opened.client).await.unwrap_or_else(|_| "unknown".into());
        opened.client.shutdown().immediate(true).await;
        hello.map(|_| (version, round_trip))
    };
    match test.await {
        Ok((version, round_trip)) => {
            let ms = round_trip.max(Duration::from_millis(1)).as_millis() as u64;
            json!({ "ok": true, "serverVersion": version, "roundTripMs": ms })
        }
        Err(error) => json!({ "ok": false, "error": AppError::redacted(error) }),
    }
}

fn secret_key(profile_id: &str) -> String {
    format!("conn:{profile_id}")
}

/// The full connection string. It holds credentials: never log or store it.
fn with_credentials(uri: &str, options: &ConnectionOptions, secret: Secret) -> String {
    if let Some(uri) = secret.uri_override.filter(|uri| !uri.is_empty()) {
        return uri;
    }
    let password = secret.password.unwrap_or_default();
    let credentials = match options.username.as_deref().map(str::trim).filter(|name| !name.is_empty()) {
        // An X.509 or cloud identity has a user name only.
        Some(name) if password.is_empty() => percent_encode(name),
        Some(name) => format!("{}:{}", percent_encode(name), percent_encode(&password)),
        None if password.is_empty() => return uri.to_owned(),
        None => percent_encode(&password),
    };
    uri.replacen("//", &format!("//{credentials}@"), 1)
}

/// Profile options under their connection-string names. The user name is part
/// of the URI and SCRAM is what the driver negotiates by itself.
fn driver_options(options: &ConnectionOptions) -> Document {
    let mut out = mongodb::bson::to_document(options).unwrap_or_default();
    out.remove("username");
    if options.auth_mechanism.as_deref() == Some("SCRAM") {
        out.remove("authMechanism");
    }
    // The Rust driver has no socket timeout; a limit per operation comes closest.
    if let Some(limit) = out.remove("socketTimeoutMS").filter(|_| options.socket_timeout_ms != Some(0)) {
        out.entry("timeoutMS".into()).or_insert(limit);
    }
    if let Some(tls) = &options.tls {
        out.insert("tls", tls.enabled);
        if let Some(allow) = tls.allow_invalid_certificates.filter(|_| tls.enabled) {
            out.insert("tlsAllowInvalidCertificates", allow);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::TlsOptions;

    #[test]
    fn credentials_are_encoded_into_the_uri() {
        let uri = "mongodb://a:1,b:2/db";
        let options = ConnectionOptions { username: Some(" us/er ".into()), ..Default::default() };
        let secret = |password: &str| Secret { password: Some(password.into()), ..Default::default() };
        assert_eq!(with_credentials(uri, &options, secret("p@ss")), "mongodb://us%2Fer:p%40ss@a:1,b:2/db");
        assert_eq!(with_credentials(uri, &options, Secret::default()), "mongodb://us%2Fer@a:1,b:2/db");
        assert_eq!(with_credentials(uri, &ConnectionOptions::default(), Secret::default()), uri);
        let secret = Secret { uri_override: Some("mongodb://x".into()), ..Default::default() };
        assert_eq!(with_credentials(uri, &options, secret), "mongodb://x");
    }

    #[test]
    fn options_use_driver_names() {
        let options = ConnectionOptions {
            username: Some("user".into()),
            auth_mechanism: Some("SCRAM".into()),
            max_pool_size: Some(5),
            timeout_ms: Some(1000),
            tls: Some(TlsOptions { enabled: true, allow_invalid_certificates: Some(true) }),
            ..Default::default()
        };
        let options = driver_options(&options);
        assert!(!options.contains_key("username") && !options.contains_key("authMechanism"));
        assert_eq!(options.get("tls"), Some(&true.into()));
        assert_eq!(options.get("tlsAllowInvalidCertificates"), Some(&true.into()));
        assert!(options.contains_key("maxPoolSize") && options.contains_key("timeoutMS"));
        let limits = |socket, operation| {
            let options =
                ConnectionOptions { socket_timeout_ms: Some(socket), timeout_ms: operation, ..Default::default() };
            let options = driver_options(&options);
            assert!(!options.contains_key("socketTimeoutMS"));
            options.get("timeoutMS").and_then(mongodb::bson::Bson::as_i64)
        };
        assert_eq!((limits(0, None), limits(7, None), limits(7, Some(9))), (None, Some(7), Some(9)));
    }
}

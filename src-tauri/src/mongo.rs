//! Opening MongoDB clients from a connection string plus option overrides.
use std::future::IntoFuture;
use std::time::Duration;

use mongodb::bson::{self, Bson, Document, doc};
use mongodb::error::Result as DriverResult;
use mongodb::options::{ClientOptions, SelectionCriteria, Tls};
use mongodb::{Client, Collection};
use serde::Deserialize;

use crate::error::{DriverError, Result};

const APP_NAME: &str = "MongoG";
/// The JavaScript driver's pool size, which the connection form documents.
const DEFAULT_MAX_POOL_SIZE: u32 = 100;
const DEFAULT_TIMEOUT_MS: u64 = 30_000;

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Namespace {
    pub database: String,
    pub collection: String,
}

pub struct Opened {
    pub client: Client,
    /// Time budget of one operation; `None` means unlimited.
    pub timeout_ms: Option<u64>,
    pub hosts: Vec<String>,
}

/// Run one driver operation within a time budget; `None` means unlimited.
pub async fn within<T>(timeout_ms: Option<u64>, operation: impl IntoFuture<Output = DriverResult<T>>) -> Result<T> {
    match timeout_ms {
        Some(ms) => match tokio::time::timeout(Duration::from_millis(ms), operation.into_future()).await {
            Ok(result) => Ok(result?),
            Err(_) => Err(DriverError::timeout(ms).into()),
        },
        None => Ok(operation.into_future().await?),
    }
}

impl Opened {
    pub fn collection(&self, namespace: &Namespace) -> Collection<Document> {
        self.client.database(&namespace.database).collection(&namespace.collection)
    }

    /// Run one driver operation within the connection's default time budget.
    pub async fn run<T>(&self, operation: impl IntoFuture<Output = DriverResult<T>>) -> Result<T> {
        within(self.timeout_ms, operation).await
    }

    pub async fn command(&self, database: &str, command: Document) -> Result<Document> {
        self.run(self.client.database(database).run_command(command)).await
    }

    /// Defaults the script driver's classes inherit from the connection.
    pub fn info(&self) -> Document {
        let mut info = doc! { "hosts": &self.hosts };
        if let Some(database) = self.client.default_database() {
            info.insert("defaultDatabase", database.name());
        }
        if let Some(concern) = self.client.read_concern().and_then(|concern| bson::to_document(concern).ok()) {
            info.insert("readConcern", concern);
        }
        if let Some(concern) = self.client.write_concern().and_then(|concern| bson::to_document(concern).ok()) {
            info.insert("writeConcern", concern);
        }
        if let Some(SelectionCriteria::ReadPreference(preference)) = self.client.selection_criteria()
            && let Ok(preference) = bson::to_document(preference)
        {
            info.insert("readPreference", preference);
        }
        info
    }
}

/// Build a client. `overrides` uses connection-string option names and wins
/// over the same option inside `uri`. No connection is made yet.
pub async fn open_client(uri: &str, overrides: &Document) -> DriverResult<Opened> {
    let (base, query) = uri.split_once('?').unwrap_or((uri, ""));
    let mut options: Vec<(String, String)> = query
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .filter(|(key, _)| !overrides.keys().any(|name| name.eq_ignore_ascii_case(key)))
        .map(|(key, value)| (key.to_owned(), value.to_owned()))
        .collect();
    for (key, value) in overrides {
        if let Some(text) = option_text(value) {
            options.push((key.clone(), percent_encode(&text)));
        }
    }
    // Two options the Rust driver takes outside the connection string.
    let timeout = take(&mut options, "timeoutMS").and_then(|value| value.parse().ok());
    let key_password = take(&mut options, "tlsCertificateKeyFilePassword");

    let query: Vec<String> = options.iter().map(|(key, value)| format!("{key}={value}")).collect();
    let slash = if base.split_once("://").is_some_and(|(_, rest)| rest.contains('/')) { "" } else { "/" };
    let mut settings = ClientOptions::parse(format!("{base}{slash}?{}", query.join("&"))).await?;
    settings.app_name.get_or_insert_with(|| APP_NAME.into());
    settings.max_pool_size.get_or_insert(DEFAULT_MAX_POOL_SIZE);
    if let (Some(password), Some(Tls::Enabled(tls))) = (key_password, &mut settings.tls) {
        tls.tls_certificate_key_file_password = Some(percent_decode(&password));
    }
    let timeout_ms = Some(timeout.unwrap_or(DEFAULT_TIMEOUT_MS)).filter(|ms| *ms > 0);
    let hosts = settings.hosts.iter().map(ToString::to_string).collect();
    Ok(Opened { client: Client::with_options(settings)?, timeout_ms, hosts })
}

fn take(options: &mut Vec<(String, String)>, name: &str) -> Option<String> {
    let index = options.iter().position(|(key, _)| key.eq_ignore_ascii_case(name))?;
    Some(options.remove(index).1)
}

fn option_text(value: &Bson) -> Option<String> {
    Some(match value {
        Bson::String(text) => text.clone(),
        Bson::Boolean(value) => value.to_string(),
        Bson::Int32(value) => value.to_string(),
        Bson::Int64(value) => value.to_string(),
        Bson::Double(value) => value.to_string(),
        _ => return None,
    })
}

pub fn percent_encode(text: &str) -> String {
    text.bytes()
        .map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => char::from(byte).to_string(),
            _ => format!("%{byte:02X}"),
        })
        .collect()
}

fn percent_decode(text: &str) -> Vec<u8> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        let hex = (bytes[index] == b'%').then(|| text.get(index + 1..index + 3)).flatten();
        match hex.and_then(|digits| u8::from_str_radix(digits, 16).ok()) {
            Some(byte) => {
                out.push(byte);
                index += 3;
            }
            None => {
                out.push(bytes[index]);
                index += 1;
            }
        }
    }
    out
}

/// Server version from `buildInfo`; `hello` does not carry it.
pub async fn server_version(client: &Client) -> DriverResult<String> {
    let info = client.database("admin").run_command(doc! { "buildInfo": 1 }).await?;
    Ok(info.get_str("version").unwrap_or("unknown").to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn overrides_win_and_timeouts_are_separate() {
        let uri = "mongodb://a:27017,b:27018/shop?appName=first&timeoutMS=5000&retryWrites=false";
        let opened = open_client(uri, &doc! { "appName": "my app", "maxPoolSize": 7 }).await.unwrap();
        assert_eq!(opened.timeout_ms, Some(5000));
        assert_eq!(opened.client.default_database().unwrap().name(), "shop");
        let opened = open_client("mongodb://localhost", &doc! { "timeoutMS": 0 }).await.unwrap();
        assert_eq!(opened.timeout_ms, None);
        assert_eq!(open_client("mongodb://localhost", &doc! {}).await.unwrap().timeout_ms, Some(30_000));
        assert!(open_client("http://localhost", &doc! {}).await.is_err());
    }

    #[test]
    fn percent_encoding_round_trips() {
        assert_eq!(percent_encode("p@s/ğ"), "p%40s%2F%C4%9F");
        assert_eq!(percent_decode("p%40s%2F%C4%9F%"), "p@s/ğ%".as_bytes());
    }
}

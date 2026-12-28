//! Looks for a newer release. Packages are downloaded from the website.
use std::sync::Mutex;
use std::time::Duration;

use semver::Version;
use serde_json::{Value, json};

use crate::error::{AppError, Category, Result};
use crate::storage::Database;
use crate::supervisor::Emit;
use crate::util::new_id;

pub const STATUS_EVENT: &str = "mongog:event:update-status";
pub const DEFAULT_FEED: &str = "https://mongog.com/update";
const RELEASES_URL: &str = "https://mongog.com/releases";
const DEVICE_ID_HEADER: &str = "X-MongoG-Device-Id";
const DEVICE_ID_SETTING: &str = "updates:device-id";
const TIMEOUT: Duration = Duration::from_secs(30);
const MANIFEST: &str = if cfg!(target_os = "macos") {
    "latest-mac.yml"
} else if cfg!(windows) {
    "latest.yml"
} else {
    "latest-linux.yml"
};

pub struct Updates {
    /// `None` in development builds, which do not look for updates.
    source: Option<Source>,
    current: String,
    emit: Emit,
    status: Mutex<Value>,
    /// Only one check runs at a time; others wait and get its result.
    checking: tokio::sync::Mutex<()>,
}

pub enum Source {
    Feed {
        url: String,
        device_id: Option<String>,
    },
    /// Isolated end-to-end tests pretend that this version is available.
    Fixed(String),
}

/// One pseudonymous id per installation. Without a stored one no id is sent, or
/// every start would look like a new device.
pub fn device_id(db: &Database) -> Option<String> {
    let valid = |id: &String| uuid::Uuid::parse_str(id).is_ok_and(|id| id.get_version_num() == 4);
    if let Some(id) = db.setting(DEVICE_ID_SETTING).ok()?.filter(valid) {
        return Some(id);
    }
    let id = new_id();
    db.set_setting(DEVICE_ID_SETTING, &id).ok()?;
    Some(id)
}

impl Updates {
    pub fn new(source: Option<Source>, current: &str, emit: Emit) -> Self {
        let status = Mutex::new(json!({ "phase": "idle" }));
        Self { source, current: current.into(), emit, status, checking: tokio::sync::Mutex::default() }
    }

    fn publish(&self, mut status: Value) {
        status["delivery"] = "website".into();
        *self.status.lock().unwrap() = status.clone();
        (self.emit)(STATUS_EVENT, status);
    }

    pub async fn check(&self) -> Value {
        if let Some(source) = &self.source {
            if let Ok(_checking) = self.checking.try_lock() {
                self.publish(json!({ "phase": "checking" }));
                self.publish(match latest_version(source).await.and_then(|latest| self.compare(&latest)) {
                    Ok(Some(version)) => json!({ "phase": "available", "version": version }),
                    Ok(None) => json!({ "phase": "up-to-date" }),
                    Err(error) => json!({ "phase": "error", "error": error.redacted().message }),
                });
            } else {
                drop(self.checking.lock().await);
            }
        }
        let mut status = match &self.source {
            Some(_) => self.status.lock().unwrap().clone(),
            None => json!({ "phase": "not-supported", "delivery": "website" }),
        };
        status["currentVersion"] = self.current.as_str().into();
        status
    }

    /// The latest version if it is newer than this one.
    fn compare(&self, latest: &str) -> Result<Option<String>> {
        let parse = |text: &str| {
            let invalid = |_| AppError::new(Category::Unknown, format!("Invalid version in the update feed: {text}"));
            Version::parse(text).map_err(invalid)
        };
        Ok((parse(latest)? > parse(&self.current)?).then(|| latest.to_owned()))
    }

    pub fn install(&self) -> Result<()> {
        Err(AppError::new(Category::Unknown, format!("Download the latest MongoG release from {RELEASES_URL}.")))
    }

    pub fn dismiss(&self) {
        self.publish(json!({ "phase": "idle" }));
    }
}

async fn latest_version(source: &Source) -> Result<String> {
    let failed = |error: &dyn std::fmt::Display| {
        AppError::new(Category::NetworkTimeout, format!("The update server could not be read: {error}"))
    };
    let (url, device_id) = match source {
        Source::Fixed(version) => return Ok(version.clone()),
        Source::Feed { url, device_id } => (format!("{}/{MANIFEST}", url.trim_end_matches('/')), device_id.clone()),
    };
    let request = move || -> Result<String, ureq::Error> {
        let agent: ureq::Agent = ureq::Agent::config_builder().timeout_global(Some(TIMEOUT)).build().into();
        let mut request = agent.get(url);
        if let Some(id) = device_id {
            request = request.header(DEVICE_ID_HEADER, id);
        }
        request.call()?.body_mut().read_to_string()
    };
    let manifest = tokio::task::spawn_blocking(request).await.map_err(|error| failed(&error))?;
    let manifest = manifest.map_err(|error| failed(&error))?;
    let version = manifest.lines().find_map(|line| line.strip_prefix("version:"));
    let version = version.map(|version| version.trim().trim_matches(['\'', '"']).to_owned());
    version.ok_or_else(|| failed(&"it returned no version"))
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};
    use std::sync::Arc;

    use super::*;

    async fn check(answer: &'static str) -> (Value, String) {
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/update/", server.local_addr().unwrap());
        let request = std::thread::spawn(move || {
            let (mut stream, _) = server.accept().unwrap();
            let mut request = [0; 2048];
            let length = stream.read(&mut request).unwrap();
            stream.write_all(answer.as_bytes()).unwrap();
            String::from_utf8_lossy(&request[..length]).to_lowercase()
        });
        let source = Source::Feed { url, device_id: Some("the-id".into()) };
        let status = Updates::new(Some(source), "1.2.28", Arc::new(|_, _| ())).check().await;
        (status, request.join().unwrap())
    }

    #[tokio::test]
    async fn newer_releases_are_reported() {
        let (status, request) =
            check("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nversion: 1.10.0\nfiles:\n  - url: a").await;
        let expected =
            json!({ "phase": "available", "version": "1.10.0", "delivery": "website", "currentVersion": "1.2.28" });
        assert_eq!(status, expected);
        assert!(request.starts_with(&format!("get /update/{MANIFEST} ")), "{request}");
        assert!(request.contains("x-mongog-device-id: the-id"), "{request}");
        let (status, _) = check("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nversion: 1.2.28\n").await;
        assert_eq!(status["phase"], "up-to-date");
        let (status, _) = check("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n").await;
        assert_eq!(status["phase"], "error");
    }
}

//! Normalized application error model. Every error that reaches the renderer
//! is an `AppError`; its text is redacted on the way out.
use serde::{Deserialize, Serialize};

use crate::redaction::redact_text;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Category {
    Authentication,
    Authorization,
    Dns,
    Tls,
    Network,
    NetworkTimeout,
    ServerSelection,
    ReplicaSet,
    InvalidConnectionString,
    InvalidQuerySyntax,
    JavaScriptRuntime,
    MongoDBCommand,
    DuplicateKey,
    Validation,
    ReadOnlyProtection,
    Cancellation,
    Serialization,
    UtilityProcessCrash,
    LocalPersistence,
    SecureStorageFailure,
    ModuleNotAllowed,
    StaleDocument,
    NotFound,
    CursorNotFound,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceRange {
    pub start_line: u32,
    pub start_col: u32,
    pub end_line: u32,
    pub end_col: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppError {
    pub category: Category,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub labels: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub statement_range: Option<SourceRange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cause_message: Option<String>,
}

pub type Result<T, E = AppError> = std::result::Result<T, E>;

impl AppError {
    pub fn new(category: Category, message: impl Into<String>) -> Self {
        Self {
            category,
            message: message.into(),
            name: None,
            code: None,
            code_name: None,
            labels: None,
            statement_range: None,
            hint: None,
            cause_message: None,
        }
    }

    pub fn validation(message: impl Into<String>) -> Self {
        Self::new(Category::Validation, message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(Category::NotFound, message)
    }

    pub fn persistence(action: &str, error: impl std::fmt::Display) -> Self {
        Self::new(Category::LocalPersistence, format!("Failed to {action}: {error}"))
    }

    pub fn cancelled(message: impl Into<String>) -> Self {
        Self::new(Category::Cancellation, message)
    }

    pub fn with_hint(mut self, hint: impl Into<String>) -> Self {
        self.hint = Some(hint.into());
        self
    }

    /// Mask credentials before the error leaves the backend.
    pub fn redacted(mut self) -> Self {
        self.message = redact_text(&self.message);
        self.hint = self.hint.map(|text| redact_text(&text));
        self.cause_message = self.cause_message.map(|text| redact_text(&text));
        self
    }
}

impl std::fmt::Display for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for AppError {}

/// The parts of a driver error the UI and user scripts can see, with the class
/// names the official JavaScript driver uses.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverError {
    pub name: &'static str,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code_name: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub error_labels: Vec<String>,
}

impl From<&mongodb::error::Error> for DriverError {
    fn from(error: &mongodb::error::Error) -> Self {
        use mongodb::error::{ErrorKind, WriteFailure};
        let mut labels: Vec<String> = error.labels().iter().cloned().collect();
        labels.sort();
        let mut out = DriverError {
            name: "MongoRuntimeError",
            message: error.kind.to_string(),
            code: None,
            code_name: None,
            error_labels: labels,
        };
        match error.kind.as_ref() {
            ErrorKind::Command(e) => {
                out.name = "MongoServerError";
                out.message = e.message.clone();
                out.code = Some(e.code.into());
                out.code_name = Some(e.code_name.clone()).filter(|name| !name.is_empty());
            }
            ErrorKind::Write(WriteFailure::WriteError(e)) => {
                out.name = "MongoServerError";
                out.message = e.message.clone();
                out.code = Some(e.code.into());
                out.code_name = e.code_name.clone();
            }
            ErrorKind::Write(WriteFailure::WriteConcernError(e)) => {
                out.name = "MongoWriteConcernError";
                out.message = e.message.clone();
                out.code = Some(e.code.into());
                out.code_name = Some(e.code_name.clone());
            }
            ErrorKind::InsertMany(e) => {
                out.name = "MongoBulkWriteError";
                if let Some(first) = e.write_errors.as_ref().and_then(|errors| errors.first()) {
                    out.message = first.message.clone();
                    out.code = Some(first.code.into());
                }
            }
            ErrorKind::Authentication { message, .. } => {
                out.name = "MongoServerError";
                out.message = message.clone();
                out.code = Some(18);
                out.code_name = Some("AuthenticationFailed".into());
            }
            ErrorKind::ServerSelection { message, .. } => {
                out.name = "MongoServerSelectionError";
                out.message = message.clone();
            }
            ErrorKind::DnsResolve { message, .. } => {
                out.name = "MongoNetworkError";
                out.message = format!("ENOTFOUND {message}");
            }
            ErrorKind::InvalidTlsConfig { message, .. } => {
                out.name = "MongoNetworkError";
                out.message = format!("TLS: {message}");
            }
            ErrorKind::Io(e) => {
                out.name = if e.kind() == std::io::ErrorKind::TimedOut {
                    "MongoNetworkTimeoutError"
                } else {
                    "MongoNetworkError"
                };
                out.message = e.to_string();
            }
            ErrorKind::ConnectionPoolCleared { message, .. } => {
                out.name = "MongoNetworkError";
                out.message = message.clone();
            }
            ErrorKind::InvalidArgument { message, .. } => {
                out.name = "MongoInvalidArgumentError";
                out.message = message.clone();
            }
            ErrorKind::Transaction { message, .. } => {
                out.name = "MongoTransactionError";
                out.message = message.clone();
            }
            _ => {}
        }
        out
    }
}

impl DriverError {
    pub fn timeout(timeout_ms: u64) -> Self {
        DriverError {
            name: "MongoOperationTimeoutError",
            message: format!("Timed out after {timeout_ms}ms"),
            code: None,
            code_name: None,
            error_labels: vec![],
        }
    }
}

impl From<DriverError> for AppError {
    fn from(e: DriverError) -> Self {
        let text = e.message.to_lowercase();
        let has = |needles: &[&str]| needles.iter().any(|needle| text.contains(needle));
        let mut hint = None;
        let category = match e.name {
            "MongoServerSelectionError" => {
                hint = if has(&["enotfound", "lookup address", "dns"]) {
                    Some("DNS resolution failed; check hostnames / SRV record.")
                } else if has(&["refused"]) {
                    Some("Connection refused; is mongod running and reachable?")
                } else if has(&["certificate", "tls", "ssl"]) {
                    Some("TLS handshake failed; check CA/cert options.")
                } else if has(&["authentication"]) {
                    Some("Authentication failed during server selection.")
                } else {
                    None
                };
                Category::ServerSelection
            }
            "MongoOperationTimeoutError" => {
                hint = Some(
                    "Raise \"Query timeout\" in Settings (or choose \"No limit\"), or the connection's Operation timeout for other actions.",
                );
                Category::NetworkTimeout
            }
            "MongoNetworkTimeoutError" => Category::NetworkTimeout,
            "MongoNetworkError" if has(&["enotfound", "lookup address", "getaddrinfo"]) => Category::Dns,
            "MongoNetworkError" if has(&["tls", "ssl", "certificate"]) => Category::Tls,
            "MongoNetworkError" if has(&["timed out", "timeout"]) => Category::NetworkTimeout,
            "MongoNetworkError" => Category::Network,
            "MongoServerError" | "MongoBulkWriteError" | "MongoWriteConcernError" => match e.code {
                Some(18 | 8000) => Category::Authentication,
                Some(13 | 31) => Category::Authorization,
                Some(11000 | 11001 | 12582) => Category::DuplicateKey,
                Some(121) => Category::Validation,
                Some(50) => Category::NetworkTimeout,
                Some(26 | 48) => Category::NotFound,
                _ => Category::MongoDBCommand,
            },
            _ => Category::MongoDBCommand,
        };
        AppError {
            category,
            message: e.message,
            name: Some(e.name.into()),
            code: e.code,
            code_name: e.code_name,
            labels: (!e.error_labels.is_empty()).then_some(e.error_labels),
            statement_range: None,
            hint: hint.map(Into::into),
            cause_message: None,
        }
        .redacted()
    }
}

impl From<mongodb::error::Error> for AppError {
    fn from(error: mongodb::error::Error) -> Self {
        DriverError::from(&error).into()
    }
}

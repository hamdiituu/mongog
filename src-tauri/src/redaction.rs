//! Credential redaction. No log line, error, history entry, profile row or
//! renderer payload may contain an unredacted URI or known secret material.
use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

const MASK: &str = "<redacted>";

macro_rules! pattern {
    ($name:ident, $source:expr) => {
        static $name: LazyLock<Regex> = LazyLock::new(|| Regex::new($source).unwrap());
    };
}

pattern!(SCHEME, r"(?i)^mongodb(?:\+srv)?://");
pattern!(USERINFO, r"(?i)^(mongodb(?:\+srv)?://)[^/?#]*@");
pattern!(KEY_VALUE, r"(?i)(password|passwd|pwd|secret|token|aws_session_token)=([^\s&;]+)");
pattern!(ANY_USERINFO, r"//[^/\s:]+:[^@\s]+@");
pattern!(EMBEDDED_URI, r#"(?i)mongodb(?:\+srv)?://[^\s"'`]+"#);
pattern!(ASSIGNMENT, r"(?i)\b(?:password|passwd|pwd|secret|token|aws_session_token)\s*=\s*([^\s,;]+)");
pattern!(SECRET_KEY, r"(?i)password|secret|token|credential|passphrase");

fn redact_patterns(input: &str) -> String {
    let masked = KEY_VALUE.replace_all(input, "$1=<redacted>");
    ANY_USERINFO.replace_all(&masked, "//<redacted>:<redacted>@").into_owned()
}

/// Mask userinfo and secret-looking `key=value` pairs in a URI or any text.
/// The match is greedy up to the last `@`, so raw `@` in passwords is covered.
pub fn redact_text(text: &str) -> String {
    redact_patterns(&USERINFO.replace(text, "${1}<redacted>@"))
}

/// True when the URI embeds userinfo credentials. Reads the authority directly
/// because seed lists (`a:1,b:2`) are not valid WHATWG URLs.
pub fn uri_contains_credentials(uri: &str) -> bool {
    let Some(scheme) = SCHEME.find(uri) else { return false };
    let authority = uri[scheme.end()..].split(['/', '?', '#']).next().unwrap_or("");
    authority.contains('@')
}

/// Err when the URI has the wrong scheme or carries credentials.
pub fn assert_uri_has_no_credentials(uri: &str) -> Result<(), String> {
    if !SCHEME.is_match(uri) {
        return Err(format!("Invalid MongoDB URI scheme: {}", redact_text(uri)));
    }
    if uri_contains_credentials(uri) {
        return Err("URI contains credentials; store secrets via the secret vault instead.".into());
    }
    Ok(())
}

/// Material that must never be written to local persistence. Narrower than log
/// redaction, so document fields such as `{ token: "hash" }` stay valid.
pub fn contains_known_secret_material(text: &str) -> bool {
    EMBEDDED_URI.find_iter(text).any(|uri| uri_contains_credentials(uri.as_str()))
        || ASSIGNMENT.captures_iter(text).any(|hit| !hit[1].starts_with(MASK))
}

pub fn value_contains_known_secret_material(value: &Value) -> bool {
    match value {
        Value::String(text) => contains_known_secret_material(text),
        Value::Array(items) => items.iter().any(value_contains_known_secret_material),
        Value::Object(map) => map.values().any(value_contains_known_secret_material),
        _ => false,
    }
}

/// Deep redactor for log and audit payloads.
pub fn redact_value(value: &Value) -> Value {
    match value {
        Value::String(text) => Value::String(redact_text(text)),
        Value::Array(items) => items.iter().map(redact_value).collect(),
        Value::Object(map) => map
            .iter()
            .map(|(key, item)| {
                let item = if SECRET_KEY.is_match(key) { MASK.into() } else { redact_value(item) };
                (key.clone(), item)
            })
            .collect(),
        other => other.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn masks_userinfo_including_raw_at_signs() {
        for (input, expected) in [
            ("mongodb://alice:s3cret@db.example.com:27017/app", "mongodb://<redacted>@db.example.com:27017/app"),
            ("mongodb://user:p@ss@host:27017/db", "mongodb://<redacted>@host:27017/db"),
            (
                "mongodb+srv://u:a@b@c@cluster.example.net/?authSource=admin",
                "mongodb+srv://<redacted>@cluster.example.net/?authSource=admin",
            ),
            ("mongodb://user:pw@host?appName=a@b", "mongodb://<redacted>@host?appName=a@b"),
            ("mongodb://host/db?appName=a@b", "mongodb://host/db?appName=a@b"),
            (
                "mongodb://localhost:27017/mydb?directConnection=true",
                "mongodb://localhost:27017/mydb?directConnection=true",
            ),
            ("connect password=hunter2 now", "connect password=<redacted> now"),
        ] {
            assert_eq!(redact_text(input), expected);
        }
        assert!(!redact_text("mongodb+srv://bob:p%40ss@c.example.net/prod?retryWrites=true").contains("p%40ss"));
        assert!(!redact_text("failed for mongodb://u:p@h/ here").contains("u:p@"));
    }

    #[test]
    fn detects_credentials() {
        assert!(uri_contains_credentials("mongodb://u:p@h/"));
        assert!(!uri_contains_credentials("mongodb://h/"));
        assert!(uri_contains_credentials("mongodb://u:p@a:27017,b:27017/db"));
        assert!(assert_uri_has_no_credentials("mongodb://u:p@h/db").unwrap_err().contains("credentials"));
        assert!(assert_uri_has_no_credentials("mongodb://a:27017,b:27018/db").is_ok());
        assert!(assert_uri_has_no_credentials("http://h/db").is_err());
    }

    #[test]
    fn redacts_deeply() {
        let out = redact_value(&json!({
            "uri": "mongodb://u:p@h/db",
            "nested": { "password": "x", "list": ["token=abc", "ok"] },
        }));
        assert_eq!(out["nested"]["password"], "<redacted>");
        assert_eq!(out["nested"]["list"], json!(["token=<redacted>", "ok"]));
        assert!(!out.to_string().contains("u:p@"));
    }

    #[test]
    fn detects_persistable_credentials_without_rejecting_document_fields() {
        assert!(contains_known_secret_material(r#"const uri = "mongodb://user:pass@host/db""#));
        assert!(contains_known_secret_material(r#"const token = "secret-value""#));
        assert!(!contains_known_secret_material(r#"{ token: "hashed-value" }"#));
        assert!(!contains_known_secret_material("password=<redacted>"));
    }
}

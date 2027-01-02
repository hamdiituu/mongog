//! Application settings defaults and normalization, mirroring
//! `src/shared/domain/workspace.ts`.
use serde_json::{Value, json};

pub const MAX_QUERY_TIMEOUT_MS: i64 = 600_000;
const DEFAULT_IDLE_TIMEOUT_MS: i64 = 3_600_000;
const MINUTE: i64 = 60_000;
const IDLE_TIMEOUTS: [i64; 7] = [15 * MINUTE, 30 * MINUTE, 60 * MINUTE, 120 * MINUTE, 240 * MINUTE, 480 * MINUTE, 0];
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

/// JSON numbers from the renderer may be written as `5` or `5.0`.
pub fn as_integer(value: &Value) -> Option<i64> {
    value
        .as_i64()
        .or_else(|| value.as_f64().filter(|n| n.fract() == 0.0 && n.abs() <= MAX_SAFE_INTEGER as f64).map(|n| n as i64))
}

fn int(value: &Value, min: i64, max: i64, fallback: i64) -> i64 {
    as_integer(value).filter(|n| (min..=max).contains(n)).unwrap_or(fallback)
}

fn flag(value: &Value, fallback: bool) -> bool {
    value.as_bool().unwrap_or(fallback)
}

fn one_of<'a>(value: &'a Value, allowed: &[&str], fallback: &'a str) -> &'a str {
    value.as_str().filter(|text| allowed.contains(text)).unwrap_or(fallback)
}

pub fn default_settings() -> Value {
    normalize_settings(&Value::Null)
}

/// Complete partial or legacy settings without replacing valid preferences.
pub fn normalize_settings(source: &Value) -> Value {
    let (editor, execution) = (&source["editor"], &source["execution"]);
    let (history, audit) = (&source["history"], &source["audit"]);
    let (collection, catalog, toolbar) = (&source["collection"], &source["catalog"], &source["toolbar"]);
    let query_default = collection["defaultView"] == "query";
    let order = |value| one_of(value, &["alphabetical", "database"], "alphabetical");
    let idle = as_integer(&source["connection"]["idleTimeoutMS"])
        .filter(|n| IDLE_TIMEOUTS.contains(n))
        .unwrap_or(DEFAULT_IDLE_TIMEOUT_MS);
    let mut out = json!({
        "schemaVersion": int(&source["schemaVersion"], 1, MAX_SAFE_INTEGER, 1),
        "theme": one_of(&source["theme"], &["dark", "light", "system"], "dark"),
        "editor": {
            "fontSize": int(&editor["fontSize"], 8, 72, 13),
            "mouseWheelZoom": flag(&editor["mouseWheelZoom"], true),
            "tabSize": int(&editor["tabSize"], 1, 16, 2),
            "wordWrap": flag(&editor["wordWrap"], false),
            "minimap": flag(&editor["minimap"], false),
        },
        "connection": { "idleTimeoutMS": idle },
        "execution": {
            "defaultTimeoutMS": int(&execution["defaultTimeoutMS"], 0, MAX_QUERY_TIMEOUT_MS, 30_000),
            "pageSize": int(&execution["pageSize"], 1, 500, 50),
            "maxRetainedPages": int(&execution["maxRetainedPages"], 1, 1_000, 20),
            "maxPreviewBytes": int(&execution["maxPreviewBytes"], 1, MAX_SAFE_INTEGER, 256 * 1024),
            "cursorIdleTimeoutMS": int(&execution["cursorIdleTimeoutMS"], 1_000, MAX_SAFE_INTEGER, 600_000),
            "maxRuntimes": int(&execution["maxRuntimes"], 1, 100, 10),
            "confirmDestructive": flag(&execution["confirmDestructive"], true),
        },
        "history": {
            "retentionDays": int(&history["retentionDays"], 1, 36_500, 90),
            "maxEntries": int(&history["maxEntries"], 1, MAX_SAFE_INTEGER, 10_000),
        },
        "audit": {
            "retentionDays": int(&audit["retentionDays"], 1, 36_500, 90),
            "maxEntries": int(&audit["maxEntries"], 100, 1_000_000, 50_000),
        },
        "collection": {
            "criteriaOpenByDefault": flag(&collection["criteriaOpenByDefault"], true),
            "defaultView": if query_default { "query" } else { "documents" },
            "autoExecuteDefaultQuery": query_default && flag(&collection["autoExecuteDefaultQuery"], false),
            "explorerOpenBehavior":
                one_of(&collection["explorerOpenBehavior"], &["new-tab", "reuse-existing"], "reuse-existing"),
        },
        "catalog": {
            "databaseOrder": order(&catalog["databaseOrder"]),
            "collectionOrder": order(&catalog["collectionOrder"]),
        },
        "toolbar": {
            "note": flag(&toolbar["note"], true),
            "query": flag(&toolbar["query"], true),
            "sql": flag(&toolbar["sql"], true),
            "search": flag(&toolbar["search"], true),
            "transfer": flag(&toolbar["transfer"], true),
        },
        "table": {
            "columnOrder": one_of(&source["table"]["columnOrder"], &["document", "alphabetical"], "alphabetical"),
        },
        "ejson": {
            "defaultMode": one_of(&source["ejson"]["defaultMode"], &["relaxed", "canonical", "mongosh"], "mongosh"),
        },
        "updates": { "sendInstallationId": flag(&source["updates"]["sendInstallationId"], true) },
    });
    let bounds = &source["window"]["bounds"];
    let number = |key: &str| bounds[key].as_f64();
    if let (Some(_), Some(_), Some(width), Some(height)) = (number("x"), number("y"), number("width"), number("height"))
        && width > 0.0
        && height > 0.0
    {
        out["window"] = json!({ "bounds": {
            "x": bounds["x"], "y": bounds["y"], "width": bounds["width"], "height": bounds["height"],
        }});
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_valid_preferences_and_replaces_invalid_ones() {
        let out = normalize_settings(&json!({
            "theme": "light",
            "editor": { "fontSize": 200, "tabSize": 4 },
            "connection": { "idleTimeoutMS": 123 },
            "execution": { "defaultTimeoutMS": 0, "pageSize": 501 },
            "collection": { "defaultView": "documents", "autoExecuteDefaultQuery": true },
        }));
        assert_eq!(out["toolbar"]["note"], true);
        assert_eq!(normalize_settings(&json!({"toolbar":{"note":false}}))["toolbar"]["note"], false);
        assert_eq!(out["updates"]["sendInstallationId"], true);
        assert_eq!(out["theme"], "light");
        assert_eq!(out["editor"]["fontSize"], 13);
        assert_eq!(out["editor"]["tabSize"], 4);
        assert_eq!(out["connection"]["idleTimeoutMS"], DEFAULT_IDLE_TIMEOUT_MS);
        assert_eq!(out["execution"]["defaultTimeoutMS"], 0);
        assert_eq!(out["execution"]["pageSize"], 50);
        assert_eq!(out["collection"]["autoExecuteDefaultQuery"], false);
        assert!(out.get("window").is_none());
    }
}

//! Checks every payload against the zod schemas of `src/shared/ipc`, which the
//! build turns into JSON Schema. Only the keywords those schemas use exist here.
use std::collections::HashMap;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Value};

static SCHEMAS: LazyLock<HashMap<String, Value>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../gen/script-host/ipc-schemas.json")).expect("the build writes valid JSON")
});
const MAX_SQL_BYTES: usize = 256 * 1024;
const MAX_BULK_BYTES: usize = 64 * 1024 * 1024;

/// Validate and clean a payload: known fields only, names trimmed, defaults set.
/// `None` for a channel that does not exist, else the problems found.
pub fn check(channel: &str, payload: &mut Value) -> Option<Result<(), String>> {
    let schema = SCHEMAS.get(channel)?;
    let result = apply(schema, payload, "").and_then(|()| refine(channel, payload));
    Some(result)
}

fn apply(schema: &Value, value: &mut Value, path: &str) -> Result<(), String> {
    let fail = |message: &str| Err(format!("{path}: {message}"));
    for keyword in ["anyOf", "oneOf"] {
        let Some(options) = schema[keyword].as_array() else { continue };
        let mut problem = String::new();
        for option in options {
            let mut candidate = value.clone();
            match apply(option, &mut candidate, path) {
                Ok(()) => {
                    *value = candidate;
                    return Ok(());
                }
                Err(error) => problem = error,
            }
        }
        return Err(problem);
    }
    let matches = match schema["type"].as_str() {
        Some("object") => value.is_object(),
        Some("array") => value.is_array(),
        Some("string") => value.is_string(),
        Some("boolean") => value.is_boolean(),
        Some("null") => value.is_null(),
        Some("number") => value.is_number(),
        Some("integer") => value.as_f64().is_some_and(|number| number.fract() == 0.0),
        _ => true,
    };
    if !matches {
        return fail(&format!("expected {}", schema["type"].as_str().unwrap_or_default()));
    }
    if schema["x-trim"] == true {
        *value = value.as_str().unwrap_or_default().trim().into();
    }
    if schema.get("const").is_some_and(|expected| expected != value)
        || schema["enum"].as_array().is_some_and(|allowed| !allowed.contains(value))
    {
        return fail("unexpected value");
    }
    match value {
        Value::Object(fields) => apply_fields(schema, fields, path)?,
        Value::Array(items) => {
            check_size(schema, "Items", items.len(), path)?;
            for (index, item) in items.iter_mut().enumerate() {
                apply(&schema["items"], item, &join(path, &index.to_string()))?;
            }
        }
        Value::String(text) => {
            check_size(schema, "Length", text.encode_utf16().count(), path)?;
            if let Some(pattern) = schema["pattern"].as_str()
                && !Regex::new(pattern).is_ok_and(|pattern| pattern.is_match(text))
            {
                return fail("invalid format");
            }
        }
        Value::Number(number) => {
            let number = number.as_f64().unwrap_or(f64::NAN);
            let limit = |name: &str| schema[name].as_f64();
            if limit("minimum").is_some_and(|minimum| number < minimum)
                || limit("exclusiveMinimum").is_some_and(|minimum| number <= minimum)
                || limit("maximum").is_some_and(|maximum| number > maximum)
            {
                return fail("number out of range");
            }
        }
        _ => {}
    }
    Ok(())
}

fn apply_fields(schema: &Value, fields: &mut Map<String, Value>, path: &str) -> Result<(), String> {
    let empty = Map::new();
    let known = schema["properties"].as_object().unwrap_or(&empty);
    if schema["additionalProperties"] == false {
        if let Some(name) = fields.keys().find(|name| !known.contains_key(*name)) {
            return Err(format!("{}: unrecognized key", join(path, name)));
        }
    } else {
        fields.retain(|name, _| known.contains_key(name));
    }
    for (name, schema) in known {
        if let Some(default) = schema.get("default") {
            fields.entry(name.as_str()).or_insert_with(|| default.clone());
        }
        if let Some(value) = fields.get_mut(name) {
            apply(schema, value, &join(path, name))?;
        }
    }
    let required = schema["required"].as_array().into_iter().flatten().filter_map(Value::as_str);
    match required.into_iter().find(|name| !fields.contains_key(*name)) {
        Some(name) => Err(format!("{}: required", join(path, name))),
        None => Ok(()),
    }
}

fn check_size(schema: &Value, unit: &str, size: usize, path: &str) -> Result<(), String> {
    let limit = |bound: &str| schema[format!("{bound}{unit}")].as_u64();
    if limit("min").is_some_and(|minimum| (size as u64) < minimum) {
        return Err(format!("{path}: too small"));
    }
    if limit("max").is_some_and(|maximum| size as u64 > maximum) {
        return Err(format!("{path}: too big"));
    }
    Ok(())
}

fn join(path: &str, name: &str) -> String {
    if path.is_empty() { name.into() } else { format!("{path}.{name}") }
}

/// The custom refinements, which JSON Schema cannot express. Names of databases
/// and collections are checked where they are used.
fn refine(channel: &str, payload: &Value) -> Result<(), String> {
    let sql = |text: &Value| match text.as_str() {
        Some(text) if text.len() > MAX_SQL_BYTES => {
            Err(format!("SQL source must not exceed {} KiB as UTF-8.", MAX_SQL_BYTES / 1024))
        }
        _ => Ok(()),
    };
    let tab_sql = |tab: &Value| {
        sql(&tab["sqlEditorContent"])?;
        if tab["kind"] == "sql" { sql(&tab["editorContent"]) } else { Ok(()) }
    };
    match channel {
        "mongog:conn:execute-sql" => sql(&payload["source"]),
        "mongog:workspace:save" => payload["state"]["tabs"].as_array().into_iter().flatten().try_for_each(tab_sql),
        "mongog:saved:item:create" | "mongog:saved:item:update" => tab_sql(&payload["payload"]["template"]),
        "mongog:conn:collection:paste" => {
            let sources = payload["documentsEjson"].as_array().into_iter().flatten().filter_map(Value::as_str);
            crate::collection::check_paste_size(sources).map_err(|error| error.message)
        }
        "mongog:conn:collection:bulk-update" | "mongog:conn:collection:bulk-delete"
            if payload.to_string().len() > MAX_BULK_BYTES =>
        {
            Err("The selection exceeds the 64 MiB limit; select fewer documents.".into())
        }
        "mongog:export:collection" if payload["scope"] == "current-page" && payload["cursorId"].is_null() => {
            Err("cursorId: Current-page export requires a cursor.".into())
        }
        "mongog:settings:save"
            if crate::settings::normalize_settings(&payload["settings"])["connection"]
                != payload["settings"]["connection"] =>
        {
            Err("settings.connection.idleTimeoutMS: Unsupported connection idle timeout.".into())
        }
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    /// A schema that starts to use another keyword must not pass unchecked.
    #[test]
    fn every_keyword_is_known() {
        const KNOWN: [&str; 23] = [
            "$schema",
            "additionalProperties",
            "anyOf",
            "const",
            "default",
            "enum",
            "exclusiveMinimum",
            "format",
            "items",
            "maxItems",
            "maxLength",
            "maximum",
            "minItems",
            "minLength",
            "minimum",
            "oneOf",
            "pattern",
            "properties",
            "required",
            "type",
            "x-trim",
            "description",
            "title",
        ];
        fn visit(schema: &Value) {
            for (keyword, value) in schema.as_object().unwrap() {
                assert!(KNOWN.contains(&keyword.as_str()), "{keyword}");
                match keyword.as_str() {
                    "properties" => value.as_object().unwrap().values().for_each(visit),
                    "anyOf" | "oneOf" => value.as_array().unwrap().iter().for_each(visit),
                    "items" => visit(value),
                    _ => {}
                }
            }
        }
        assert_eq!(SCHEMAS.len(), 92);
        SCHEMAS.values().for_each(visit);
    }

    #[test]
    fn payloads_are_checked_and_cleaned() {
        let check = |channel: &str, mut payload: Value| {
            check(&format!("mongog:{channel}"), &mut payload).expect("a known channel").map(|()| payload)
        };
        let group = check("conn:create-group", json!({ "name": "A", "extra": 1 })).unwrap();
        assert_eq!(group, json!({ "name": "A" }));
        assert_eq!(check("conn:create-group", json!({ "name": "" })).unwrap_err(), "name: too small");
        assert_eq!(check("conn:create-group", json!({})).unwrap_err(), "name: required");
        assert_eq!(check("updates:check", json!({ "a": 1 })).unwrap_err(), "a: unrecognized key");
        assert_eq!(
            check("audit:list", json!({ "filter": { "text": " a " } })).unwrap(),
            json!({ "filter": { "text": "a" }, "limit": 100, "offset": 0 })
        );
        let folder = json!({ "name": "  ", "connectionId": null, "parentId": null });
        assert!(check("saved:folder:create", folder).is_err());
        assert!(check("export:cancel", json!({ "connectionId": "c", "jobId": "x" })).is_err());
        let sql = |source: String| {
            check("conn:execute-sql", json!({ "connectionId": "c", "database": "d", "source": source }))
        };
        assert!(sql("SELECT".into()).is_ok());
        assert!(sql("ü".repeat(MAX_SQL_BYTES / 2 + 1)).is_err());
        let settings = crate::settings::default_settings();
        assert!(check("settings:save", json!({ "settings": settings })).is_ok());
        let mut settings = settings;
        settings["connection"]["idleTimeoutMS"] = 7.into();
        assert!(check("settings:save", json!({ "settings": settings })).is_err());
    }
}

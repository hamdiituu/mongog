//! Field paths and types inferred from a bounded sample of a collection.
use std::collections::HashMap;
use std::time::Duration;

use futures_util::TryStreamExt;
use mongodb::bson::{Bson, Document, doc};
use serde_json::{Value, json};

use crate::ejson;
use crate::error::Result;
use crate::mongo::{Namespace, Opened};
use crate::names::locale_order;

const DEFAULT_SAMPLE_SIZE: i64 = 1000;
const MAX_SAMPLE_SIZE: i64 = 5000;
const MAX_TIME: Duration = Duration::from_secs(10);
const MAX_DEPTH: usize = 8;
const MAX_PATHS: usize = 2000;
const MAX_ARRAY_ITEMS: usize = 50;
const MAX_EXAMPLE_BYTES: usize = 200;

#[derive(Default)]
struct Field {
    count: usize,
    types: Vec<(&'static str, usize)>,
    element_types: Vec<&'static str>,
    example: Option<String>,
}

type Fields = HashMap<String, Field>;

pub async fn sample(server: &Opened, namespace: &Namespace, sample_size: Option<i64>) -> Result<Value> {
    let sample_size = sample_size.unwrap_or(DEFAULT_SAMPLE_SIZE).min(MAX_SAMPLE_SIZE);
    let (fields, sampled) = server
        .run(async {
            let collection = server.collection(namespace);
            let mut cursor =
                collection.aggregate([doc! { "$sample": { "size": sample_size } }]).max_time(MAX_TIME).await?;
            let (mut fields, mut sampled) = (Fields::new(), 0);
            while let Some(document) = cursor.try_next().await? {
                sampled += 1;
                walk(&document, "", 0, &mut fields);
            }
            Ok((fields, sampled))
        })
        .await?;
    Ok(json!({ "fields": describe(fields, sampled), "sampledCount": sampled, "sampleSize": sample_size }))
}

fn describe(fields: Fields, sampled: usize) -> Vec<Value> {
    let mut fields: Vec<(String, Field)> = fields.into_iter().collect();
    fields.sort_by(|(a_path, a), (b_path, b)| b.count.cmp(&a.count).then_with(|| locale_order(a_path, b_path)));
    let describe = |(path, mut field): (String, Field)| {
        field.types.sort_by_key(|(_, count)| std::cmp::Reverse(*count));
        let total: usize = field.types.iter().map(|(_, count)| count).sum();
        let kind =
            |(name, count): &(&str, usize)| json!({ "bsonType": name, "proportion": *count as f64 / total as f64 });
        let mut info = json!({
            "path": path,
            "types": field.types.iter().map(kind).collect::<Vec<_>>(),
            "presence": field.count as f64 / sampled as f64,
        });
        if let Some(example) = field.example {
            info["exampleEjson"] = example.into();
        }
        if !field.element_types.is_empty() {
            info["arrayElementTypes"] = field.element_types.into();
        }
        info
    };
    fields.into_iter().map(describe).collect()
}

fn walk(document: &Document, prefix: &str, depth: usize, fields: &mut Fields) {
    if depth > MAX_DEPTH {
        return;
    }
    for (key, value) in document {
        if fields.len() >= MAX_PATHS {
            return;
        }
        let path = if prefix.is_empty() { key.clone() } else { format!("{prefix}.{key}") };
        let name = type_name(value);
        let field = fields.entry(path.clone()).or_default();
        field.count += 1;
        match field.types.iter_mut().find(|(known, _)| *known == name) {
            Some((_, count)) => *count += 1,
            None => field.types.push((name, 1)),
        }
        match value {
            Bson::Document(nested) => walk(nested, &path, depth + 1, fields),
            Bson::Array(items) => {
                for item in items.iter().take(MAX_ARRAY_ITEMS) {
                    let name = type_name(item);
                    let types = &mut fields.get_mut(&path).expect("inserted above").element_types;
                    if !types.contains(&name) {
                        types.push(name);
                    }
                    if let Bson::Document(nested) = item {
                        walk(nested, &format!("{path}[]"), depth + 1, fields);
                    }
                }
            }
            scalar => {
                field.example.get_or_insert_with(|| ejson::envelope(scalar, MAX_EXAMPLE_BYTES).ejson);
            }
        }
    }
}

fn type_name(value: &Bson) -> &'static str {
    match value {
        Bson::Double(_) => "double",
        Bson::String(_) => "string",
        Bson::Array(_) => "array",
        Bson::Document(_) => "object",
        Bson::Boolean(_) => "bool",
        Bson::Null => "null",
        Bson::Undefined => "undefined",
        Bson::RegularExpression(_) => "bsonregexp",
        Bson::JavaScriptCode(_) | Bson::JavaScriptCodeWithScope(_) => "code",
        Bson::Int32(_) => "int32",
        Bson::Int64(_) => "long",
        Bson::Timestamp(_) => "timestamp",
        Bson::Binary(_) => "binary",
        Bson::ObjectId(_) => "objectid",
        Bson::DateTime(_) => "date",
        Bson::Symbol(_) => "bsonsymbol",
        Bson::Decimal128(_) => "decimal128",
        Bson::MaxKey => "maxkey",
        Bson::MinKey => "minkey",
        Bson::DbPointer(_) => "dbref",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn describes_nested_fields_and_arrays() {
        let mut fields = Fields::new();
        walk(&doc! { "_id": 1, "a": { "b": "x" }, "list": [{ "c": 1.5 }, 2] }, "", 0, &mut fields);
        walk(&doc! { "_id": "two" }, "", 0, &mut fields);
        let fields = describe(fields, 2);
        let paths: Vec<_> = fields.iter().map(|field| field["path"].as_str().unwrap()).collect();
        assert_eq!(paths, ["_id", "a", "a.b", "list", "list[].c"]);
        assert_eq!(fields[0]["types"][0], json!({ "bsonType": "int32", "proportion": 0.5 }));
        assert_eq!(
            fields[2],
            json!({
                "path": "a.b", "types": [{ "bsonType": "string", "proportion": 1.0 }],
                "presence": 0.5, "exampleEjson": "\"x\"",
            })
        );
        assert_eq!(fields[3]["arrayElementTypes"], json!(["object", "int32"]));
    }
}

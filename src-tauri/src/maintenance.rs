//! Namespace maintenance. Long writes use the driver directly, without the
//! short operation budget. IPC keeps the runtime busy for the whole request.
use futures_util::TryStreamExt;
use mongodb::Database;
use mongodb::bson::{Bson, Document, doc};
use serde_json::{Value, json};

use crate::ejson::{self, Mode};
use crate::error::{AppError, Result};
use crate::expression::{strict_document, strict_value};
use crate::mongo::{Namespace, Opened};
use crate::names::{assert_collection_namespace, assert_database_name};
use crate::util::new_id;

fn check_pipeline(value: &Bson) -> Result<()> {
    let invalid = || AppError::validation("Pipeline must be an array of documents.");
    for item in value.as_array().ok_or_else(invalid)? {
        let stage = item.as_document().ok_or_else(invalid)?;
        if stage.contains_key("$out") || stage.contains_key("$merge") {
            return Err(AppError::validation("View pipelines cannot contain $out or $merge."));
        }
        for key in ["$lookup", "$unionWith"] {
            if let Ok(child) = stage.get_document(key)
                && let Some(pipeline) = child.get("pipeline")
            {
                check_pipeline(pipeline)?;
            }
        }
        if let Ok(facets) = stage.get_document("$facet") {
            for pipeline in facets.values() {
                check_pipeline(pipeline)?;
            }
        }
    }
    Ok(())
}

fn view_options(source: &str, pipeline: &str) -> Result<Document> {
    let pipeline = strict_value(pipeline, "Pipeline")?;
    check_pipeline(&pipeline)?;
    Ok(doc! { "viewOn": source, "pipeline": pipeline })
}

async fn lookup(db: &Database, name: &str) -> Result<Option<Document>> {
    let command = doc! { "listCollections": 1, "filter": { "name": name }, "cursor": {} };
    Ok(db.run_cursor_command(command).await?.try_next().await?)
}

async fn source_info(db: &Database, name: &str) -> Result<Document> {
    lookup(db, name).await?.ok_or_else(|| AppError::not_found(format!("Collection \"{name}\" does not exist.")))
}

async fn check_target(db: &Database, name: &str) -> Result<()> {
    assert_collection_namespace(db.name(), name)?;
    if lookup(db, name).await?.is_some() {
        return Err(AppError::validation(format!("Collection \"{name}\" already exists.")));
    }
    Ok(())
}

pub async fn create(server: &Opened, ns: &Namespace, options: &str, view: Option<(&str, &str)>) -> Result<Value> {
    let options = if let Some((source, pipeline)) = view {
        view_options(source, pipeline)?
    } else if options.trim().is_empty() {
        Document::new()
    } else {
        let options = strict_document(options, "Options")?;
        if options.contains_key("create") {
            return Err(AppError::validation("Options cannot contain a create key."));
        }
        if options.keys().any(|k| !k.is_empty() && k.bytes().all(|c| c.is_ascii_digit())) {
            return Err(AppError::validation("Options cannot contain numeric keys."));
        }
        if let Some(pipeline) = options.get("pipeline") {
            check_pipeline(pipeline)?;
        }
        options
    };
    check_target(&server.client.database(&ns.database), &ns.collection).await?;
    let mut command = doc! { "create": &ns.collection };
    command.extend(options);
    server.command(&ns.database, command).await?;
    Ok(json!({ "collection": ns.collection }))
}

async fn clear(db: &Database, name: &str) -> Result<u64> {
    Ok(db.collection::<Document>(name).delete_many(doc! {}).await?.deleted_count)
}

pub async fn empty_collection(server: &Opened, ns: &Namespace) -> Result<Value> {
    assert_collection_namespace(&ns.database, &ns.collection)?;
    let db = server.client.database(&ns.database);
    if source_info(&db, &ns.collection).await?.get_str("type") == Ok("view") {
        return Err(AppError::validation("Cannot empty a view."));
    }
    Ok(json!({ "deletedCount": clear(&db, &ns.collection).await? }))
}

pub async fn empty_database(server: &Opened, database: &str) -> Result<Value> {
    assert_database_name(database)?;
    let db = server.client.database(database);
    let mut cursor = db.run_cursor_command(doc! { "listCollections": 1, "nameOnly": true, "cursor": {} }).await?;
    let mut names = vec![];
    while let Some(info) = cursor.try_next().await? {
        if let Ok(name) = info.get_str("name")
            && info.get_str("type") == Ok("collection")
            && !name.starts_with("system.")
        {
            names.push(name.to_owned());
        }
    }
    names.sort();
    let (mut total, mut failed, mut results) = (0, 0, vec![]);
    for name in names {
        match clear(&db, &name).await {
            Ok(count) => {
                total += count;
                results.push(json!({ "collection": name, "deletedCount": count }));
            }
            Err(error) => {
                failed += 1;
                results.push(json!({ "collection": name, "deletedCount": 0, "error": error.redacted() }));
            }
        }
    }
    Ok(json!({ "deletedCount": total, "failedCount": failed, "results": results }))
}

pub async fn duplicate(server: &Opened, ns: &Namespace, new_name: &str, copy_documents: bool) -> Result<Value> {
    let Namespace { database, collection } = ns;
    let db = server.client.database(database);
    assert_collection_namespace(database, collection)?;
    let info = source_info(&db, collection).await?;
    let options = info.get_document("options").cloned().unwrap_or_default();
    if info.get_str("type") != Ok("collection") || options.contains_key("timeseries") {
        return Err(AppError::validation("Cannot duplicate views or time-series collections."));
    }
    check_target(&db, new_name).await?;
    let mut cursor = db.run_cursor_command(doc! { "listIndexes": collection, "cursor": {} }).await?;
    let mut indexes = vec![];
    while let Some(mut index) = cursor.try_next().await? {
        if index.get_str("name") == Ok("_id_") || index.get_bool("clustered") == Ok(true) {
            continue;
        }
        index.remove("v");
        index.remove("ns");
        indexes.push(index);
    }

    // Publish atomically so cleanup can never drop a concurrent creator's destination.
    let target = format!("mongog_copy_{}", new_id());
    let mut create = doc! { "create": &target };
    create.extend(options);
    db.run_command(create).await?;
    let copy: Result<()> = async {
        if copy_documents {
            db.run_command(doc! {
                "aggregate": collection, "cursor": {}, "bypassDocumentValidation": true,
                "pipeline": [{ "$merge": { "into": &target, "whenMatched": "fail", "whenNotMatched": "insert" } }],
            }).await?;
        }
        if !indexes.is_empty() {
            db.run_command(doc! { "createIndexes": &target, "indexes": indexes }).await?;
        }
        server.client.database("admin").run_command(doc! {
            "renameCollection": format!("{database}.{target}"), "to": format!("{database}.{new_name}"), "dropTarget": false,
        }).await?;
        Ok(())
    }.await;
    if let Err(error) = copy {
        let _ = db.run_command(doc! { "drop": target }).await;
        return Err(error);
    }
    Ok(json!({ "collection": new_name }))
}

fn number(row: &Document, key: &str) -> i64 {
    match row.get(key) {
        Some(Bson::Int32(value)) => (*value).into(),
        Some(Bson::Int64(value)) => *value,
        Some(Bson::Double(value)) => *value as i64,
        _ => 0,
    }
}

fn sum_stats(rows: &[Document]) -> Value {
    let sum = |key: &str| {
        rows.iter().filter_map(|r| r.get_document("storageStats").ok()).map(|row| number(row, key)).sum::<i64>()
    };
    let (count, size) = (sum("count"), sum("size"));
    json!({
        "documents": count, "dataSize": size,
        "avgDocumentSize": if count > 0 { size as f64 / count as f64 } else { 0.0 },
        "storageSize": sum("storageSize"), "indexes": sum("nindexes"), "totalIndexSize": sum("totalIndexSize"),
    })
}

pub async fn properties(server: &Opened, ns: &Namespace) -> Result<Value> {
    let db = server.client.database(&ns.database);
    let info = source_info(&db, &ns.collection).await?;
    let kind = info.get_str("type").unwrap_or("collection");
    let options = info.get_document("options").cloned().unwrap_or_default();
    let mut result = json!({ "type": kind, "optionsEjson": ejson::render(&options.into(), Mode::Canonical) });
    if kind != "view" {
        let pipeline = [doc! { "$collStats": { "storageStats": {} } }];
        let rows: Vec<Document> =
            server.run(async { server.collection(ns).aggregate(pipeline).await?.try_collect().await }).await?;
        result["stats"] = sum_stats(&rows);
    }
    Ok(result)
}

pub async fn database_stats(server: &Opened, database: &str) -> Result<Value> {
    let stats = server.command(database, doc! { "dbStats": 1 }).await?;
    let mut result = json!({});
    for key in ["collections", "views", "objects", "dataSize", "storageSize", "indexes", "indexSize"] {
        result[key] = number(&stats, key).into();
    }
    Ok(result)
}

pub async fn set_validation(server: &Opened, ns: &Namespace, text: &str, level: &str, action: &str) -> Result<Value> {
    let validator = if text.trim().is_empty() { Document::new() } else { strict_document(text, "Validator")? };
    server
        .command(
            &ns.database,
            doc! {
                "collMod": &ns.collection, "validator": validator, "validationLevel": level, "validationAction": action,
            },
        )
        .await?;
    Ok(json!({ "updated": true }))
}

pub async fn update_view(server: &Opened, ns: &Namespace, source: &str, pipeline: &str) -> Result<Value> {
    let mut command = doc! { "collMod": &ns.collection };
    command.extend(view_options(source, pipeline)?);
    server.command(&ns.database, command).await?;
    Ok(json!({ "updated": true }))
}

pub async fn set_index_hidden(server: &Opened, ns: &Namespace, name: &str, hidden: bool) -> Result<Value> {
    if name == "_id_" {
        return Err(AppError::validation("The required _id_ index cannot be hidden."));
    }
    server
        .command(&ns.database, doc! { "collMod": &ns.collection, "index": { "name": name, "hidden": hidden } })
        .await?;
    Ok(json!({ "updated": true }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn combine_shards_and_reject_writing_pipelines() {
        let rows = [
            doc! { "storageStats": { "count": 1, "size": 50, "nindexes": 2 } },
            doc! { "storageStats": { "count": 4_i64, "size": 100.0, "nindexes": 3 } },
        ];
        let stats = sum_stats(&rows);
        assert_eq!(stats["avgDocumentSize"], 30.0);
        assert_eq!(stats["indexes"], 5);
        for pipeline in [r#"[{"$out":"x"}]"#, r#"[{"$facet":{"a":[{"$merge":"x"}]}}]"#, "{}", "[1]"] {
            assert!(view_options("source", pipeline).is_err());
        }
    }
}

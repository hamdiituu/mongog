//! Indexes, explain, database search and GridFS.
use std::path::Path;

use futures_util::{AsyncReadExt, AsyncWriteExt, TryStreamExt};
use mongodb::bson::{Bson, Document, doc};
use mongodb::gridfs::GridFsBucket;
use mongodb::options::GridFsBucketOptions;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

use crate::ejson::{self, MAX_PREVIEW_BYTES, envelope};
use crate::error::{AppError, Category, Result};
use crate::expression::{strict_document, strict_object_id};
use crate::mongo::{Namespace, Opened};

const MAX_EXPLAIN_BYTES: usize = 2 * 1024 * 1024;
const COPY_BUFFER_BYTES: usize = 256 * 1024;

pub async fn list_indexes(server: &Opened, namespace: &Namespace) -> Result<Value> {
    let command = doc! { "listIndexes": &namespace.collection, "cursor": {} };
    let indexes: Vec<Document> = server
        .run(async {
            server.client.database(&namespace.database).run_cursor_command(command).await?.try_collect().await
        })
        .await?;
    Ok(indexes.iter().map(describe_index).collect())
}

fn describe_index(index: &Document) -> Value {
    let flag = |name| index.get_bool(name).unwrap_or(false);
    let key = index.get("key").cloned().unwrap_or(Bson::Null);
    let mut out = json!({
        "name": index.get_str("name").unwrap_or("<unnamed>"),
        "key": envelope(&key, MAX_PREVIEW_BYTES),
        "unique": flag("unique"), "sparse": flag("sparse"), "hidden": flag("hidden"),
    });
    if let Some(seconds) = index.get("expireAfterSeconds").and_then(number) {
        out["expireAfterSeconds"] = json!(seconds);
    }
    if let Some(filter) = index.get("partialFilterExpression") {
        out["partialFilterExpression"] = json!(envelope(filter, MAX_PREVIEW_BYTES));
    }
    out
}

fn number(value: &Bson) -> Option<i64> {
    match value {
        Bson::Int32(value) => Some((*value).into()),
        Bson::Int64(value) => Some(*value),
        Bson::Double(value) => Some(*value as i64),
        _ => None,
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexInput {
    #[serde(flatten)]
    pub namespace: Namespace,
    pub keys_ejson: String,
    pub name: Option<String>,
    pub unique: Option<bool>,
    pub sparse: Option<bool>,
    pub hidden: Option<bool>,
    pub expire_after_seconds: Option<i64>,
    pub partial_filter_ejson: Option<String>,
}

pub async fn create_index(server: &Opened, input: &IndexInput) -> Result<Value> {
    let keys = strict_document(&input.keys_ejson, "Index keys")?;
    if keys.is_empty() {
        return Err(AppError::validation("Index keys must contain at least one field."));
    }
    let name = input.name.clone().unwrap_or_else(|| index_name(&keys));
    let mut index = doc! { "key": keys, "name": &name };
    for (option, value) in [("unique", input.unique), ("sparse", input.sparse), ("hidden", input.hidden)] {
        if let Some(value) = value {
            index.insert(option, value);
        }
    }
    if let Some(seconds) = input.expire_after_seconds {
        index.insert("expireAfterSeconds", seconds);
    }
    if let Some(filter) = &input.partial_filter_ejson {
        index.insert("partialFilterExpression", strict_document(filter, "Partial filter")?);
    }
    let Namespace { database, collection } = &input.namespace;
    server.command(database, doc! { "createIndexes": collection, "indexes": [index] }).await?;
    Ok(json!({ "name": name }))
}

/// The name drivers give an index by default, such as `a_1_b_-1`.
fn index_name(keys: &Document) -> String {
    let part = |(key, value): (&String, &Bson)| match value {
        Bson::String(kind) => format!("{key}_{kind}"),
        other => format!("{key}_{}", ejson::render(other, ejson::Mode::Relaxed)),
    };
    keys.iter().map(part).collect::<Vec<_>>().join("_")
}

pub async fn drop_index(server: &Opened, namespace: &Namespace, name: &str) -> Result<Value> {
    if name == "_id_" {
        return Err(AppError::validation("The required _id_ index cannot be dropped."));
    }
    server.command(&namespace.database, doc! { "dropIndexes": &namespace.collection, "index": name }).await?;
    Ok(json!({ "dropped": name }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExplainInput {
    #[serde(flatten)]
    pub namespace: Namespace,
    pub filter_ejson: String,
    pub sort_ejson: Option<String>,
    pub projection_ejson: Option<String>,
    pub verbosity: String,
}

pub async fn explain(server: &Opened, input: &ExplainInput) -> Result<Value> {
    let mut find =
        doc! { "find": &input.namespace.collection, "filter": strict_document(&input.filter_ejson, "Filter")? };
    for (name, label, source) in
        [("sort", "Sort", &input.sort_ejson), ("projection", "Projection", &input.projection_ejson)]
    {
        if let Some(source) = source {
            let document = strict_document(source, label)?;
            if !document.is_empty() {
                find.insert(name, document);
            }
        }
    }
    find.insert("maxTimeMS", 30_000);
    let plan =
        server.command(&input.namespace.database, doc! { "explain": find, "verbosity": &input.verbosity }).await?;
    Ok(json!(envelope(&plan.into(), MAX_EXPLAIN_BYTES)))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchInput {
    pub database: String,
    pub text: String,
    pub max_collections: Option<usize>,
    pub max_documents_per_collection: Option<i64>,
    pub max_results: Option<usize>,
}

/// Search the text of a bounded number of documents in every collection.
pub async fn global_search(server: &Opened, input: &SearchInput) -> Result<Value> {
    let needle = input.text.trim().to_lowercase();
    if needle.is_empty() {
        return Err(AppError::validation("Search text cannot be empty."));
    }
    let per_collection = input.max_documents_per_collection.unwrap_or(500);
    let max_results = input.max_results.unwrap_or(100);
    let database = server.client.database(&input.database);

    let (mut matches, mut scanned_collections, mut scanned_documents) = (vec![], 0, 0);
    let mut collections = server.run(database.list_collections()).await?;
    while let Some(info) = server.run(collections.try_next()).await? {
        if info.collection_type != mongodb::results::CollectionType::Collection || info.name.starts_with("system.") {
            continue;
        }
        if scanned_collections == input.max_collections.unwrap_or(50) || matches.len() == max_results {
            break;
        }
        scanned_collections += 1;
        let collection = database.collection::<Document>(&info.name);
        let mut cursor = server.run(collection.find(doc! {}).limit(per_collection)).await?;
        while matches.len() < max_results {
            let Some(document) = server.run(cursor.try_next()).await? else { break };
            scanned_documents += 1;
            let document = Bson::Document(document);
            if ejson::compact(&document).to_lowercase().contains(&needle) {
                matches.push(json!({ "collection": info.name, "document": envelope(&document, MAX_PREVIEW_BYTES) }));
            }
        }
    }
    let truncated = matches.len() >= max_results;
    Ok(json!({
        "matches": matches, "scannedCollections": scanned_collections, "scannedDocuments": scanned_documents,
        "maxDocumentsPerCollection": per_collection, "truncated": truncated, "sampled": true,
    }))
}

fn bucket(server: &Opened, database: &str, name: &str) -> GridFsBucket {
    let options = GridFsBucketOptions::builder().bucket_name(name.to_owned()).build();
    server.client.database(database).gridfs_bucket(options)
}

pub async fn list_files(server: &Opened, database: &str, bucket: &str, limit: i64) -> Result<Value> {
    let files = server.client.database(database).collection::<Document>(&format!("{bucket}.files"));
    let files: Vec<Document> = server
        .run(async { files.find(doc! {}).sort(doc! { "uploadDate": -1 }).limit(limit).await?.try_collect().await })
        .await?;
    let describe = |file: &Document| {
        let id = file.get("_id").cloned().unwrap_or(Bson::Null);
        let uploaded = file.get_datetime("uploadDate").ok().and_then(|date| ejson::iso_date(date.timestamp_millis()));
        let mut out = json!({
            "id": envelope(&id, MAX_PREVIEW_BYTES),
            "filename": file.get_str("filename").unwrap_or_default(),
            "length": file.get("length").and_then(number).unwrap_or_default(),
            "chunkSize": file.get("chunkSize").and_then(number).unwrap_or_default(),
            "uploadDate": uploaded.unwrap_or_default(),
        });
        if let Some(metadata) = file.get("metadata").filter(|metadata| **metadata != Bson::Null) {
            out["metadata"] = json!(envelope(metadata, MAX_PREVIEW_BYTES));
        }
        out
    };
    Ok(files.iter().map(describe).collect())
}

pub async fn upload_file(
    server: &Opened,
    database: &str,
    bucket_name: &str,
    source: &Path,
    metadata: Option<&str>,
) -> Result<Value> {
    let metadata = metadata.map(|text| strict_document(text, "GridFS metadata")).transpose()?;
    let mut file = tokio::fs::File::open(source).await.map_err(|error| file_error("read", &error))?;
    if !file.metadata().await.is_ok_and(|info| info.is_file()) {
        return Err(AppError::validation("The selected GridFS source is not a file."));
    }
    let filename = source.file_name().unwrap_or_default().to_string_lossy().into_owned();
    let bucket = bucket(server, database, bucket_name);
    let mut open = bucket.open_upload_stream(&filename);
    if let Some(metadata) = metadata {
        open = open.metadata(metadata);
    }
    let mut upload = open.await?;
    let mut buffer = vec![0; COPY_BUFFER_BYTES];
    let mut length = 0;
    loop {
        let read = file.read(&mut buffer).await.map_err(|error| file_error("read", &error))?;
        if read == 0 {
            break;
        }
        length += read;
        upload.write_all(&buffer[..read]).await.map_err(stream_error)?;
    }
    upload.close().await.map_err(stream_error)?;
    Ok(json!({ "id": envelope(upload.id(), MAX_PREVIEW_BYTES), "filename": filename, "length": length }))
}

pub async fn download_file(
    server: &Opened,
    database: &str,
    bucket_name: &str,
    id: &str,
    destination: &Path,
) -> Result<Value> {
    let id = strict_object_id(id, "GridFS file id")?;
    let mut download = bucket(server, database, bucket_name).open_download_stream(id.into()).await?;
    let mut file = tokio::fs::File::create(destination).await.map_err(|error| file_error("written", &error))?;
    let mut buffer = vec![0; COPY_BUFFER_BYTES];
    loop {
        let read = download.read(&mut buffer).await.map_err(stream_error)?;
        if read == 0 {
            break;
        }
        file.write_all(&buffer[..read]).await.map_err(|error| file_error("written", &error))?;
    }
    file.flush().await.map_err(|error| file_error("written", &error))?;
    Ok(json!({ "downloaded": true }))
}

pub async fn delete_file(server: &Opened, database: &str, bucket_name: &str, id: &str) -> Result<Value> {
    let id = strict_object_id(id, "GridFS file id")?;
    server.run(bucket(server, database, bucket_name).delete(id.into())).await?;
    Ok(json!({ "deleted": true }))
}

/// GridFS streams wrap driver errors in I/O errors.
fn stream_error(error: std::io::Error) -> AppError {
    match error.get_ref().and_then(|inner| inner.downcast_ref::<mongodb::error::Error>()) {
        Some(inner) => inner.clone().into(),
        None => AppError::new(Category::Network, error.to_string()),
    }
}

/// `action` is "read" or "written". The path the user picked is never repeated.
pub fn file_error(action: &str, error: &std::io::Error) -> AppError {
    AppError::new(Category::LocalPersistence, format!("The file could not be {action}: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_index_names() {
        assert_eq!(index_name(&doc! { "a": 1, "b.c": -1, "t": "text", "d": 1.0 }), "a_1_b.c_-1_t_text_d_1");
    }
}

//! Reads and writes of the Documents browser.
mod paste;
pub use paste::{check_paste_size, paste};

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use futures_util::{StreamExt, TryStreamExt, stream};
use mongodb::bson::{Bson, Document, doc};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::ejson;
use crate::error::{AppError, Category, Result};
use crate::expression::Expressions;
use crate::mongo::{Namespace, Opened, within};
use crate::pages::PageBuilder;

/// Exact counts on large collections take longer than a page read.
const COUNT_TIMEOUT_FLOOR_MS: u64 = 110_000;
const DEFAULT_FIND_TIMEOUT_MS: u64 = 30_000;
const MAX_BULK_DOCUMENTS: usize = 500;
const BULK_CONCURRENCY: usize = 8;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FindInput {
    #[serde(flatten)]
    pub namespace: Namespace,
    pub filter_ejson: String,
    pub sort_ejson: Option<String>,
    pub projection_ejson: Option<String>,
    pub page_size: u64,
    #[serde(default)]
    pub skip: u64,
}

/// Read one page; the flag tells whether more documents follow. `timeout_ms`
/// is the query timeout from Settings, where 0 means no limit.
pub async fn find_page(
    server: &Opened,
    expressions: &Expressions,
    input: &FindInput,
    timeout_ms: Option<u64>,
) -> Result<(PageBuilder, bool)> {
    let filter = expressions.document(&input.filter_ejson, "Filter").await?;
    let sort = expressions.optional_document(input.sort_ejson.as_deref(), "Sort").await?;
    let projection = expressions.optional_document(input.projection_ejson.as_deref(), "Projection").await?;
    let limit = timeout_ms.unwrap_or(DEFAULT_FIND_TIMEOUT_MS);
    let page_size = input.page_size as usize;

    let collection = server.collection(&input.namespace);
    let mut find = collection
        .find(filter)
        .sort(stable_page_sort(sort.unwrap_or_default()))
        .skip(input.skip)
        // One document beyond the page tells whether another page exists.
        .limit(input.page_size as i64 + 1);
    if let Some(projection) = projection {
        find = find.projection(projection);
    }
    if limit > 0 {
        find = find.max_time(Duration::from_millis(limit));
    }
    within(Some(limit).filter(|ms| *ms > 0), async {
        let mut cursor = find.await?;
        let mut page = PageBuilder::default();
        while let Some(document) = cursor.try_next().await? {
            if page.len() == page_size || !page.push(document) {
                return Ok((page, true));
            }
        }
        Ok((page, false))
    })
    .await
}

/// Skip/limit pages need a total order. `_id` breaks ties; `$natural` cannot be
/// combined with it.
pub fn stable_page_sort(mut sort: Document) -> Document {
    if !sort.contains_key("_id") && !sort.contains_key("$natural") {
        sort.insert("_id", 1);
    }
    sort
}

pub async fn count(
    server: &Opened,
    expressions: &Expressions,
    namespace: &Namespace,
    filter: &str,
    timeout_ms: Option<u64>,
) -> Result<Value> {
    let filter = expressions.document(filter, "Filter").await?;
    let limit = match timeout_ms {
        Some(0) => None,
        other => Some(other.unwrap_or_default().max(COUNT_TIMEOUT_FLOOR_MS)),
    };
    let collection = server.collection(namespace);
    let mut count = collection.count_documents(filter);
    if let Some(ms) = limit {
        count = count.max_time(Duration::from_millis(ms));
    }
    Ok(json!({ "count": within(limit, count).await? }))
}

pub async fn insert(
    server: &Opened,
    expressions: &Expressions,
    namespace: &Namespace,
    document: &str,
) -> Result<Value> {
    let document = expressions.document(document, "Document").await?;
    let result = server.run(server.collection(namespace).insert_one(document)).await?;
    let id = ejson::envelope(&result.inserted_id, ejson::MAX_PREVIEW_BYTES);
    Ok(json!({ "acknowledged": true, "insertedId": id }))
}

pub async fn replace(
    server: &Opened,
    expressions: &Expressions,
    namespace: &Namespace,
    original: &str,
    document: &str,
) -> Result<Value> {
    let original = expressions.document(original, "Original document").await?;
    let replacement = expressions.document(document, "Document").await?;
    assert_id_unchanged(&original, &replacement)?;
    let collection = server.collection(namespace);
    let result = server.run(collection.replace_one(optimistic_filter(&original), replacement)).await?;
    if result.matched_count == 0 {
        return Err(conflict(server, namespace, &original).await);
    }
    Ok(json!({ "acknowledged": true, "matchedCount": result.matched_count, "modifiedCount": result.modified_count }))
}

pub async fn delete(
    server: &Opened,
    expressions: &Expressions,
    namespace: &Namespace,
    original: &str,
) -> Result<Value> {
    let original = expressions.document(original, "Original document").await?;
    document_id(&original, "Original document")?;
    let deleted = server.run(server.collection(namespace).delete_one(optimistic_filter(&original))).await?;
    if deleted.deleted_count == 0 {
        return Err(conflict(server, namespace, &original).await);
    }
    Ok(json!({ "acknowledged": true, "deletedCount": deleted.deleted_count }))
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum BulkChange {
    Field { path: String, operation: String, value_ejson: Option<String> },
    Replace { documents_ejson: Vec<String> },
}

pub async fn bulk_update(
    server: &Opened,
    expressions: &Expressions,
    namespace: &Namespace,
    originals: &[String],
    change: &BulkChange,
) -> Result<Value> {
    let originals = bulk_originals(expressions, originals, "Bulk update").await?;
    // One write per original, prepared before the first is sent.
    let writes: Vec<Write> = match change {
        BulkChange::Replace { documents_ejson } => {
            if documents_ejson.len() != originals.len() {
                return Err(AppError::validation(
                    "Bulk replacement must contain exactly one document for every original.",
                ));
            }
            let replacements = parse_all(expressions, documents_ejson, "Replacement document").await?;
            assert_unique_ids(&replacements, "Replacement documents")?;
            let mut by_id = HashMap::new();
            for replacement in replacements {
                by_id.insert(ejson::compact(document_id(&replacement, "Document")?), replacement);
            }
            let replacement = |original: &Document| {
                by_id
                    .remove(&ejson::compact(&original["_id"]))
                    .map(Write::Replace)
                    .ok_or_else(|| AppError::validation("Replacement documents must preserve the original _id set."))
            };
            originals.iter().map(replacement).collect::<Result<_>>()?
        }
        BulkChange::Field { path, operation, value_ejson } => {
            let path = field_path(path)?;
            let update = match value_ejson {
                Some(value) if operation == "set" => {
                    doc! { "$set": { path: expressions.value(value, "Field value").await? } }
                }
                _ => doc! { "$unset": { path: "" } },
            };
            originals.iter().map(|_| Write::Update(update.clone())).collect()
        }
    };

    let collection = server.collection(namespace);
    let items = originals.into_iter().zip(writes).enumerate().map(|(index, (original, write))| {
        let collection = &collection;
        async move {
            let filter = optimistic_filter(&original);
            let result = match write {
                Write::Replace(replacement) => server.run(collection.replace_one(filter, replacement)).await,
                Write::Update(update) => server.run(collection.update_one(filter, update)).await,
            };
            match result {
                Ok(result) if result.matched_count > 0 => {
                    json!({ "index": index, "status": "success", "modified": result.modified_count > 0 })
                }
                Ok(_) => failed_item(index, conflict(server, namespace, &original).await),
                Err(error) => failed_item(index, error),
            }
        }
    });
    let items: Vec<Value> = stream::iter(items).buffered(BULK_CONCURRENCY).collect().await;
    let matched = items.iter().filter(|item| item["status"] == "success").count();
    let modified = items.iter().filter(|item| item["modified"] == true).count();
    Ok(json!({
        "requestedCount": items.len(), "matchedCount": matched, "modifiedCount": modified,
        "unchangedCount": matched - modified, "failedCount": items.len() - matched, "items": items,
    }))
}

enum Write {
    Replace(Document),
    Update(Document),
}

pub async fn bulk_delete(
    server: &Opened,
    expressions: &Expressions,
    namespace: &Namespace,
    originals: &[String],
) -> Result<Value> {
    let originals = bulk_originals(expressions, originals, "Bulk delete").await?;
    let collection = server.collection(namespace);
    let items = originals.into_iter().enumerate().map(|(index, original)| {
        let collection = &collection;
        async move {
            match server.run(collection.delete_one(optimistic_filter(&original))).await {
                Ok(result) if result.deleted_count > 0 => json!({ "index": index, "status": "success" }),
                Ok(_) => failed_item(index, conflict(server, namespace, &original).await),
                Err(error) => failed_item(index, error),
            }
        }
    });
    let items: Vec<Value> = stream::iter(items).buffered(BULK_CONCURRENCY).collect().await;
    let deleted = items.iter().filter(|item| item["status"] == "success").count();
    Ok(json!({
        "requestedCount": items.len(), "deletedCount": deleted,
        "failedCount": items.len() - deleted, "items": items,
    }))
}

pub async fn rename(server: &Opened, namespace: &Namespace, new_name: &str) -> Result<Value> {
    let Namespace { database, collection } = namespace;
    if new_name == collection {
        return Err(AppError::validation("The new collection name must be different."));
    }
    let command = doc! {
        "renameCollection": format!("{database}.{collection}"),
        "to": format!("{database}.{new_name}"),
        "dropTarget": false,
    };
    server.command("admin", command).await?;
    Ok(json!({ "oldName": collection, "newName": new_name }))
}

pub async fn drop(server: &Opened, namespace: &Namespace) -> Result<Value> {
    server.run(server.collection(namespace).drop()).await?;
    Ok(json!({ "dropped": true }))
}

fn failed_item(index: usize, error: AppError) -> Value {
    json!({ "index": index, "status": "error", "error": error.redacted() })
}

async fn parse_all(expressions: &Expressions, sources: &[String], label: &str) -> Result<Vec<Document>> {
    let mut documents = Vec::with_capacity(sources.len());
    for (index, source) in sources.iter().enumerate() {
        documents.push(expressions.document(source, &format!("{label} {}", index + 1)).await?);
    }
    Ok(documents)
}

/// Validate the whole batch before the first write, so that bad input cannot
/// leave it half applied.
async fn bulk_originals(expressions: &Expressions, sources: &[String], action: &str) -> Result<Vec<Document>> {
    if sources.is_empty() || sources.len() > MAX_BULK_DOCUMENTS {
        return Err(AppError::validation(format!("{action} requires between 1 and 500 original documents.")));
    }
    let documents = parse_all(expressions, sources, "Original document").await?;
    for (index, document) in documents.iter().enumerate() {
        document_id(document, &format!("Original document {}", index + 1))?;
    }
    assert_unique_ids(&documents, "Original documents")?;
    Ok(documents)
}

fn document_id<'a>(document: &'a Document, label: &str) -> Result<&'a Bson> {
    document.get("_id").ok_or_else(|| AppError::validation(format!("{label} must include an _id field.")))
}

fn assert_unique_ids(documents: &[Document], label: &str) -> Result<()> {
    let mut ids = HashSet::new();
    for document in documents {
        if !ids.insert(ejson::compact(document_id(document, "Document")?)) {
            return Err(AppError::validation(format!("{label} contain a duplicate _id value.")));
        }
    }
    Ok(())
}

fn assert_id_unchanged(original: &Document, replacement: &Document) -> Result<()> {
    let original = document_id(original, "Original document")?;
    let replacement = document_id(replacement, "Replacement document")?;
    if ejson::compact(original) != ejson::compact(replacement) {
        return Err(AppError::validation("The immutable _id field cannot be changed."));
    }
    Ok(())
}

fn field_path(path: &str) -> Result<&str> {
    let path = path.trim();
    let error = if path.is_empty() {
        "Field path cannot be empty."
    } else if path == "_id" || path.starts_with("_id.") {
        "The immutable _id field cannot be changed."
    } else if path.contains('\0') {
        "Field path cannot contain null characters."
    } else if path.split('.').any(str::is_empty) {
        "Field path cannot contain empty segments."
    } else if path.split('.').any(|segment| segment.starts_with('$')) {
        "Field path cannot contain positional or operator segments."
    } else {
        return Ok(path);
    };
    Err(AppError::validation(error))
}

/// Match the identity and the exact document that was loaded, so a concurrent
/// change fails the write instead of being overwritten.
fn optimistic_filter(original: &Document) -> Document {
    doc! {
        "_id": original["_id"].clone(),
        "$expr": { "$eq": ["$$ROOT", { "$literal": original.clone() }] },
    }
}

async fn conflict(server: &Opened, namespace: &Namespace, original: &Document) -> AppError {
    let filter = doc! { "_id": original["_id"].clone() };
    match server.run(server.collection(namespace).find_one(filter).projection(doc! { "_id": 1 })).await {
        Ok(Some(_)) => AppError::new(
            Category::StaleDocument,
            "The document changed after it was loaded. Refresh before applying this operation.",
        ),
        Ok(None) => AppError::not_found("The document no longer exists."),
        Err(error) => error,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn page_sort_is_always_total() {
        assert_eq!(stable_page_sort(doc! {}), doc! { "_id": 1 });
        assert_eq!(stable_page_sort(doc! { "a": -1 }), doc! { "a": -1, "_id": 1 });
        assert_eq!(stable_page_sort(doc! { "_id": -1 }), doc! { "_id": -1 });
        assert_eq!(stable_page_sort(doc! { "$natural": 1 }), doc! { "$natural": 1 });
    }

    #[test]
    fn field_paths_are_checked() {
        assert_eq!(field_path(" a.b ").unwrap(), "a.b");
        for path in ["", "_id", "_id.x", "a..b", "a.$", "a\0"] {
            assert!(field_path(path).is_err(), "{path:?}");
        }
    }
}

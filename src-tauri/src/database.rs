//! Database listing, creation, removal and the steps of a rename.
use futures_util::TryStreamExt;
use mongodb::bson::{Bson, Document, doc};
use serde_json::{Value, json};

use crate::error::{AppError, Result};
use crate::mongo::{Opened, within};
use crate::names::{assert_collection_namespace, assert_database_name, locale_order, same_database_name};

pub async fn list_databases(server: &Opened) -> Result<Value> {
    Ok(database_names(server, server.timeout_ms).await?.into_iter().map(|name| json!({ "name": name })).collect())
}

pub async fn list_collections(server: &Opened, database: &str) -> Result<Value> {
    // `list_collection_names` would drop the type.
    let command = doc! { "listCollections": 1, "nameOnly": true, "cursor": {} };
    let collections: Vec<Document> = server
        .run(async { server.client.database(database).run_cursor_command(command).await?.try_collect().await })
        .await?;
    let collection = |info: &Document| json!({ "name": info.get_str("name").ok(), "type": info.get_str("type").ok() });
    Ok(collections.iter().map(collection).collect())
}

async fn database_names(server: &Opened, timeout_ms: Option<u64>) -> Result<Vec<String>> {
    let command = doc! { "listDatabases": 1, "nameOnly": true };
    let reply = within(timeout_ms, server.client.database("admin").run_command(command)).await?;
    let databases = reply.get_array("databases").map(Vec::as_slice).unwrap_or_default();
    let name = |item: &Bson| item.as_document()?.get_str("name").ok().map(str::to_owned);
    Ok(databases.iter().filter_map(name).filter(|name| !name.is_empty()).collect())
}

pub async fn create(server: &Opened, database: &str, collection: &str) -> Result<Value> {
    assert_database_name(database)?;
    assert_collection_namespace(database, collection)?;
    if database_names(server, server.timeout_ms).await?.iter().any(|name| same_database_name(name, database)) {
        return Err(AppError::validation(format!("Database \"{database}\" already exists.")));
    }
    server.run(server.client.database(database).create_collection(collection)).await?;
    Ok(json!({ "database": database, "collection": collection }))
}

pub async fn drop(server: &Opened, database: &str) -> Result<Value> {
    server.run(server.client.database(database).drop()).await?;
    Ok(json!({ "dropped": true }))
}

/// Check that every collection can move and return their names in order.
pub async fn preflight_rename(server: &Opened, source: &str, target: &str) -> Result<Vec<String>> {
    assert_database_name(source)?;
    assert_database_name(target)?;
    if same_database_name(source, target) {
        return Err(AppError::validation("The new database name must be different."));
    }
    let hello = server.client.database("admin").run_command(doc! { "hello": 1 }).await?;
    if hello.get_str("msg") == Ok("isdbgrid") {
        return Err(AppError::validation("Database rename is not supported for sharded MongoDB deployments."));
    }
    let names = database_names(server, None).await?;
    if !names.iter().any(|name| name == source) {
        return Err(AppError::not_found(format!("Source database \"{source}\" no longer exists.")));
    }
    if names.iter().any(|name| same_database_name(name, target)) {
        return Err(AppError::validation(format!("Target database \"{target}\" already exists.")));
    }

    let command = doc! { "listCollections": 1, "cursor": {} };
    let mut cursor = server.client.database(source).run_cursor_command(command).await?;
    let mut collections = vec![];
    while let Some(info) = cursor.try_next().await? {
        let name = info.get_str("name").unwrap_or_default();
        let kind = info.get_str("type").unwrap_or("collection");
        let has_option = |option| info.get_document("options").is_ok_and(|options| options.contains_key(option));
        let unsupported = if kind != "collection" {
            format!("{kind} namespace")
        } else if name.starts_with("system.") {
            "system collection".into()
        } else if has_option("timeseries") {
            "time-series collection".into()
        } else if name.starts_with("enxcol_.") || has_option("encryptedFields") {
            "Queryable Encryption collection".into()
        } else {
            assert_collection_namespace(target, name)?;
            collections.push(name.to_owned());
            continue;
        };
        return Err(AppError::validation(format!("Database rename does not support {unsupported} \"{name}\".")));
    }
    if collections.is_empty() {
        return Err(AppError::validation(format!("Source database \"{source}\" has no collections to move.")));
    }
    collections.sort_by(|left, right| locale_order(left, right));
    Ok(collections)
}

pub async fn move_collection(server: &Opened, source: &str, target: &str, collection: &str) -> Result<()> {
    assert_database_name(source)?;
    assert_database_name(target)?;
    assert_collection_namespace(source, collection)?;
    assert_collection_namespace(target, collection)?;
    let command = doc! {
        "renameCollection": format!("{source}.{collection}"),
        "to": format!("{target}.{collection}"),
        "dropTarget": false,
    };
    server.client.database("admin").run_command(command).await?;
    Ok(())
}

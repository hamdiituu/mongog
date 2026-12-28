use std::collections::HashSet;

use rusqlite::{Connection, OptionalExtension, Row, params, params_from_iter};
use serde_json::{Value, json};

use super::{Database, Persist, row_to_json};
use crate::error::{AppError, Result};
use crate::util::{new_id, now_ms};

const MAX_FOLDER_DEPTH: i64 = 32;

const FOLDER_COLUMNS: [(&str, &str); 6] = [
    ("id", "id"),
    ("name", "name"),
    ("connectionId", "connection_id"),
    ("parentId", "parent_id"),
    ("createdAt", "created_at"),
    ("updatedAt", "updated_at"),
];

const ITEM_COLUMNS: [(&str, &str); 9] = [
    ("id", "id"),
    ("name", "name"),
    ("type", "item_type"),
    ("folderId", "folder_id"),
    ("connectionId", "connection_id"),
    ("database", "database_name"),
    ("collection", "collection_name"),
    ("createdAt", "created_at"),
    ("updatedAt", "updated_at"),
];

const NULLABLE: [&str; 5] = ["connectionId", "parentId", "folderId", "database", "collection"];

const TREE: &str = "WITH RECURSIVE tree(id, depth) AS (
    SELECT id, 0 FROM saved_folders WHERE id = ?1
    UNION ALL
    SELECT child.id, tree.depth + 1 FROM saved_folders child JOIN tree ON child.parent_id = tree.id
  )";

fn folder(row: &Row) -> rusqlite::Result<Value> {
    row_to_json(row, &FOLDER_COLUMNS, &NULLABLE).map(Value::Object)
}

fn item(row: &Row) -> rusqlite::Result<(Value, String, String)> {
    let base = row_to_json(row, &ITEM_COLUMNS, &NULLABLE)?;
    Ok((base.into(), row.get("tags_json")?, row.get("payload_json")?))
}

fn complete_item((mut base, tags, payload): (Value, String, String)) -> Result<Value> {
    let invalid = |_| AppError::new(
        crate::error::Category::LocalPersistence,
        "A saved item contains invalid local data.",
    );
    let payload: Value = serde_json::from_str(&payload).map_err(invalid)?;
    if payload["type"] != base["type"] {
        return Err(AppError::new(
            crate::error::Category::LocalPersistence,
            "A saved item type does not match its local payload.",
        ));
    }
    base["tags"] = serde_json::from_str(&tags).map_err(invalid)?;
    base["payload"] = payload;
    Ok(base)
}

fn folder_by_id(db: &Connection, id: &str) -> Result<Option<Value>> {
    db.query_row("SELECT * FROM saved_folders WHERE id = ?", [id], folder).optional().persist("read saved folder")
}

fn item_by_id(db: &Connection, id: &str) -> Result<Option<Value>> {
    db.query_row("SELECT * FROM saved_items WHERE id = ?", [id], item)
        .optional()
        .persist("read saved item")?
        .map(complete_item)
        .transpose()
}

fn subtree(db: &Connection, id: &str) -> Result<(Vec<String>, i64)> {
    let rows: Vec<(String, i64)> = db
        .prepare(&format!("{TREE} SELECT id, depth FROM tree"))
        .and_then(|mut s| s.query_map([id], |row| Ok((row.get(0)?, row.get(1)?)))?.collect())
        .persist("read saved folder tree")?;
    let height = rows.iter().map(|row| row.1).max().unwrap_or(0);
    Ok((rows.into_iter().map(|row| row.0).collect(), height))
}

fn assert_parent(db: &Connection, parent: &Value, connection: &Value, what: &str) -> Result<()> {
    let Some(parent) = parent.as_str() else { return Ok(()) };
    let (missing, mismatch) = if what == "item" {
        ("Saved folder not found.", "Saved item and folder must belong to the same connection.")
    } else {
        ("Parent saved folder not found.", "Saved folder and parent must belong to the same connection.")
    };
    let folder = folder_by_id(db, parent)?.ok_or_else(|| AppError::not_found(missing))?;
    if folder["connectionId"] != *connection {
        return Err(AppError::validation(mismatch));
    }
    Ok(())
}

fn assert_name(db: &Connection, name: &Value, connection: &Value, parent: &Value, excluded: Option<&str>) -> Result<()> {
    let wanted = name.as_str().unwrap_or_default().to_lowercase();
    let siblings: Vec<(String, String)> = db
        .prepare(
            "SELECT id, name FROM saved_folders WHERE connection_id IS ?1 AND parent_id IS ?2
             UNION ALL
             SELECT id, name FROM saved_items WHERE connection_id IS ?1 AND folder_id IS ?2",
        )
        .and_then(|mut s| {
            s.query_map(params![connection.as_str(), parent.as_str()], |row| Ok((row.get(0)?, row.get(1)?)))?.collect()
        })
        .persist("check saved names")?;
    if siblings.iter().any(|(id, name)| Some(id.as_str()) != excluded && name.to_lowercase() == wanted) {
        return Err(AppError::validation("A saved folder or item with this name already exists here."));
    }
    Ok(())
}

fn assert_depth(db: &Connection, parent: &Value, subtree_height: i64) -> Result<()> {
    let mut visited = HashSet::new();
    let mut current = parent.as_str().map(str::to_owned);
    while let Some(id) = current {
        if !visited.insert(id.clone()) {
            return Err(AppError::validation("Saved folder hierarchy contains a cycle."));
        }
        let folder =
            folder_by_id(db, &id)?.ok_or_else(|| AppError::not_found("Parent saved folder not found."))?;
        current = folder["parentId"].as_str().map(str::to_owned);
    }
    if 1 + visited.len() as i64 + subtree_height > MAX_FOLDER_DEPTH {
        return Err(AppError::validation(format!("Saved folders support up to {MAX_FOLDER_DEPTH} levels.")));
    }
    Ok(())
}

/// Inputs are validated `CreateSaved*Input` / `UpdateSaved*Input` objects.
impl Database {
    pub fn saved_library(&self) -> Result<Value> {
        let db = self.lock();
        let folders: Vec<Value> = db
            .prepare("SELECT * FROM saved_folders ORDER BY name COLLATE NOCASE ASC, created_at ASC")
            .and_then(|mut s| s.query_map([], folder)?.collect())
            .persist("list saved folders")?;
        let items: Vec<_> = db
            .prepare("SELECT * FROM saved_items ORDER BY name COLLATE NOCASE ASC, created_at ASC")
            .and_then(|mut s| s.query_map([], item)?.collect())
            .persist("list saved items")?;
        let items: Vec<Value> = items.into_iter().map(complete_item).collect::<Result<_>>()?;
        Ok(json!({ "folders": folders, "items": items }))
    }

    pub fn create_saved_folder(&self, input: &Value) -> Result<Value> {
        let db = self.lock();
        assert_parent(&db, &input["parentId"], &input["connectionId"], "folder")?;
        assert_name(&db, &input["name"], &input["connectionId"], &input["parentId"], None)?;
        assert_depth(&db, &input["parentId"], 0)?;
        let (id, now) = (new_id(), now_ms());
        db.execute(
            "INSERT INTO saved_folders (id, name, connection_id, parent_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?5, ?5)",
            params![id, input["name"].as_str(), input["connectionId"].as_str(), input["parentId"].as_str(), now],
        )
        .persist("create saved folder")?;
        folder_by_id(&db, &id)?.ok_or_else(|| AppError::not_found("Saved folder not found."))
    }

    pub fn update_saved_folder(&self, input: &Value) -> Result<Value> {
        let mut db = self.lock();
        let id = input["id"].as_str().unwrap_or_default();
        let missing = || AppError::not_found("Saved folder not found.");
        let existing = folder_by_id(&db, id)?.ok_or_else(missing)?;
        let (parent, connection) = (&input["parentId"], &input["connectionId"]);
        if parent == id {
            return Err(AppError::validation("A folder cannot contain itself."));
        }
        assert_parent(&db, parent, connection, "folder")?;
        assert_name(&db, &input["name"], connection, parent, Some(id))?;
        let (ids, height) = subtree(&db, id)?;
        assert_depth(&db, parent, height)?;
        if parent.as_str().is_some_and(|parent| ids.iter().any(|id| id == parent)) {
            return Err(AppError::validation("A folder cannot be moved into one of its descendants."));
        }
        let moved = existing["connectionId"] != *connection;
        let run = |db: &mut Connection| -> rusqlite::Result<()> {
            let now = now_ms();
            let tx = db.transaction()?;
            tx.execute(
                "UPDATE saved_folders SET name = ?, connection_id = ?, parent_id = ?, updated_at = ? WHERE id = ?",
                params![input["name"].as_str(), connection.as_str(), parent.as_str(), now, id],
            )?;
            if moved {
                for (table, column) in [("saved_folders", "id"), ("saved_items", "folder_id")] {
                    tx.execute(
                        &format!(
                            "{TREE} UPDATE {table} SET connection_id = ?2, updated_at = ?3
                             WHERE {column} IN (SELECT id FROM tree)"
                        ),
                        params![id, connection.as_str(), now],
                    )?;
                }
            }
            tx.commit()
        };
        run(&mut db).persist("update saved folder")?;
        folder_by_id(&db, id)?.ok_or_else(missing)
    }

    pub fn delete_saved_folder(&self, id: &str) -> Result<Value> {
        let db = self.lock();
        if folder_by_id(&db, id)?.is_none() {
            return Err(AppError::not_found("Saved folder not found."));
        }
        let (folders, _) = subtree(&db, id)?;
        let marks = vec!["?"; folders.len()].join(",");
        let items: Vec<String> = db
            .prepare(&format!("SELECT id FROM saved_items WHERE folder_id IN ({marks})"))
            .and_then(|mut s| s.query_map(params_from_iter(&folders), |row| row.get(0))?.collect())
            .persist("delete saved folder")?;
        db.execute("DELETE FROM saved_folders WHERE id = ?", [id]).persist("delete saved folder")?;
        Ok(json!({ "deletedFolderIds": folders, "deletedItemIds": items }))
    }

    /// Creates the item, or updates it when `input` carries an `id`.
    pub fn save_item(&self, input: &Value) -> Result<Value> {
        let db = self.lock();
        let missing = || AppError::not_found("Saved item not found.");
        let existing = input["id"].as_str();
        if let Some(id) = existing {
            item_by_id(&db, id)?.ok_or_else(missing)?;
        }
        if input["payload"]["type"] != input["type"] {
            return Err(AppError::validation("Saved item type and payload must match."));
        }
        assert_parent(&db, &input["folderId"], &input["connectionId"], "item")?;
        assert_name(&db, &input["name"], &input["connectionId"], &input["folderId"], existing)?;
        let id = existing.map_or_else(new_id, str::to_owned);
        let now = now_ms();
        db.execute(
            "INSERT INTO saved_items
               (id, name, item_type, folder_id, connection_id, database_name, collection_name,
                tags_json, payload_json, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?10, ?10)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name, item_type = excluded.item_type, folder_id = excluded.folder_id,
               connection_id = excluded.connection_id, database_name = excluded.database_name,
               collection_name = excluded.collection_name, tags_json = excluded.tags_json,
               payload_json = excluded.payload_json, updated_at = excluded.updated_at",
            params![
                id,
                input["name"].as_str(),
                input["type"].as_str(),
                input["folderId"].as_str(),
                input["connectionId"].as_str(),
                input["database"].as_str(),
                input["collection"].as_str(),
                input["tags"].to_string(),
                input["payload"].to_string(),
                now,
            ],
        )
        .persist("save saved item")?;
        item_by_id(&db, &id)?.ok_or_else(missing)
    }

    pub fn delete_saved_item(&self, id: &str) -> Result<()> {
        let removed = self.lock().execute("DELETE FROM saved_items WHERE id = ?", [id]).persist("delete saved item")?;
        if removed == 0 {
            return Err(AppError::not_found("Saved item not found."));
        }
        Ok(())
    }

    pub fn rename_saved_collection(&self, connection: &str, database: &str, old: &str, new: &str) -> Result<()> {
        self.lock()
            .execute(
                "UPDATE saved_items SET collection_name = ?, updated_at = ?
                 WHERE connection_id = ? AND database_name = ? AND collection_name = ?",
                params![new, now_ms(), connection, database, old],
            )
            .persist("rename saved collection references")?;
        Ok(())
    }
}

//! MongoDB's rules for database and collection names.
use crate::error::{AppError, Result};

pub fn database_name_error(name: &str) -> Option<String> {
    let forbidden = |c: char| c.is_whitespace() || c == '\u{feff}' || "/\\.\"$*<>:|?\0".contains(c);
    if name.is_empty() || name != name.trim() {
        Some("Database name cannot be empty or have leading/trailing whitespace.".into())
    } else if name.len() >= 64 {
        Some("Database name must be shorter than 64 UTF-8 bytes.".into())
    } else if name.contains(forbidden) {
        Some("Database name contains a character MongoDB does not allow.".into())
    } else if is_protected_database(name) {
        Some(format!("Database name \"{name}\" is reserved by MongoDB."))
    } else {
        None
    }
}

pub fn is_protected_database(name: &str) -> bool {
    matches!(name.to_lowercase().as_str(), "admin" | "config" | "local")
}

pub fn collection_name_error(name: &str) -> Option<&'static str> {
    if name.is_empty() || name != name.trim() {
        Some("Collection name cannot be empty or have leading/trailing whitespace.")
    } else if name.contains('\0') {
        Some("Collection name cannot contain a null character.")
    } else if name.contains('$') {
        Some("Collection name cannot contain \"$\".")
    } else if name.starts_with("system.") {
        Some("Collection name uses MongoDB's reserved system namespace.")
    } else {
        None
    }
}

pub fn namespace_length_error(database: &str, collection: &str) -> Option<&'static str> {
    (database.len() + 1 + collection.len() > 255)
        .then_some("Database and collection name together must not exceed 255 UTF-8 bytes.")
}

pub fn assert_database_name(name: &str) -> Result<()> {
    database_name_error(name).map_or(Ok(()), |message| Err(AppError::validation(message)))
}

pub fn assert_collection_namespace(database: &str, collection: &str) -> Result<()> {
    collection_name_error(collection)
        .or_else(|| namespace_length_error(database, collection))
        .map_or(Ok(()), |message| Err(AppError::validation(message)))
}

pub fn same_database_name(left: &str, right: &str) -> bool {
    left.to_lowercase() == right.to_lowercase()
}

/// Close to `localeCompare`: letters sort together whatever their case.
pub fn locale_order(left: &str, right: &str) -> std::cmp::Ordering {
    left.to_lowercase().cmp(&right.to_lowercase()).then_with(|| right.cmp(left))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_follow_the_server_rules() {
        assert_eq!(database_name_error("shop"), None);
        for name in ["", " a", "a b", "a.b", "Admin", &"x".repeat(64)] {
            assert!(database_name_error(name).is_some(), "{name:?}");
        }
        assert_eq!(collection_name_error("a.b c"), None);
        for name in ["", "a ", "a$b", "system.users", "a\0"] {
            assert!(collection_name_error(name).is_some(), "{name:?}");
        }
        assert!(namespace_length_error("db", &"x".repeat(253)).is_some());
        assert!(namespace_length_error("db", &"x".repeat(252)).is_none());
    }
}

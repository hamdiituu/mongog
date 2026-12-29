//! Extended JSON and shell-style literals typed by the user. Plain Extended
//! JSON is parsed here; anything else goes through the TypeScript literal parser
//! in a script host that has no database connection.
use mongodb::bson::{Bson, Document, oid::ObjectId};
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::sync::Mutex;

use crate::ejson;
use crate::error::{AppError, Category, Result};
use crate::script::{HostConfig, ScriptHost};

/// One helper host for the whole app, started when first needed.
#[derive(Default)]
pub struct Expressions {
    host: Mutex<Option<Arc<ScriptHost>>>,
}

impl Expressions {
    pub async fn call(&self, method: &'static str, args: Value) -> Result<Value> {
        let host = {
            let mut slot = self.host.lock().await;
            match slot.as_ref().filter(|host| host.is_alive()) {
                Some(host) => host.clone(),
                None => {
                    let config = HostConfig {
                        run_op: Box::new(|_, _| Box::pin(async { Err("{}".into()) })),
                        emit: Box::new(|_| ()),
                    };
                    slot.insert(ScriptHost::start(config).await?).clone()
                }
            }
        };
        host.call(method, args).await
    }

    async fn parse(&self, method: &'static str, source: &str, label: &str) -> Result<Bson> {
        let value = match ejson::parse(source) {
            Ok(value) => value,
            Err(strict_error) => {
                let text = self.call(method, json!({ "source": source, "label": label })).await.map_err(|error| {
                    // Keep the parser's own message, with the plain JSON failure as its cause.
                    AppError { name: Some("SyntaxError".into()), cause_message: Some(strict_error), ..error }
                })?;
                ejson::parse(text.as_str().unwrap_or_default()).map_err(|cause| AppError {
                    cause_message: Some(cause),
                    ..AppError::validation(format!("{label} contains invalid Extended JSON data."))
                })?
            }
        };
        refuse_executable_operators(&value, label)?;
        Ok(value)
    }

    pub async fn document(&self, source: &str, label: &str) -> Result<Document> {
        into_document(self.parse("parseDocument", source, label).await?, label, "JSON object")
    }

    pub async fn optional_document(&self, source: Option<&str>, label: &str) -> Result<Option<Document>> {
        match source {
            Some(source) if !source.is_empty() => self.document(source, label).await.map(Some),
            _ => Ok(None),
        }
    }

    pub async fn value(&self, source: &str, label: &str) -> Result<Bson> {
        self.parse("parseValue", source, label).await
    }

    pub async fn documents(&self, source: &str, label: &str) -> Result<Vec<Document>> {
        let Bson::Array(items) = self.parse("parseDocuments", source, label).await? else {
            return Err(AppError::validation(format!("{label} must be an array of document objects.")));
        };
        items
            .into_iter()
            .enumerate()
            .map(|(index, item)| into_document(item, &format!("{label} entry {}", index + 1), "document object"))
            .collect()
    }
}

/// Administration forms accept only Extended JSON.
pub fn strict_value(source: &str, label: &str) -> Result<Bson> {
    ejson::parse(source).map_err(|cause| AppError {
        name: Some("SyntaxError".into()),
        cause_message: Some(cause),
        ..AppError::validation(format!("{label} is not valid Extended JSON."))
    })
}

pub fn strict_document(source: &str, label: &str) -> Result<Document> {
    into_document(strict_value(source, label)?, label, "JSON object")
}

pub fn strict_object_id(source: &str, label: &str) -> Result<ObjectId> {
    match strict_value(source, label)? {
        Bson::ObjectId(id) => Ok(id),
        _ => Err(AppError::validation(format!("{label} must be an ObjectId."))),
    }
}

fn into_document(value: Bson, label: &str, kind: &str) -> Result<Document> {
    match value {
        Bson::Document(document) => Ok(document),
        _ => Err(AppError::new(Category::Validation, format!("{label} must be a {kind}."))),
    }
}

pub(crate) fn refuse_executable_operators(value: &Bson, label: &str) -> Result<()> {
    match value {
        Bson::Array(items) => items.iter().try_for_each(|item| refuse_executable_operators(item, label)),
        Bson::Document(document) => document.iter().try_for_each(|(key, value)| {
            if matches!(key.as_str(), "$where" | "$function" | "$accumulator") {
                return Err(AppError::validation(format!(
                    "{label} does not allow the executable MongoDB operator {key}."
                )));
            }
            refuse_executable_operators(value, label)
        }),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use mongodb::bson::doc;

    use super::*;

    #[tokio::test]
    async fn accepts_json_and_shell_literals() {
        let expressions = Expressions::default();
        assert_eq!(expressions.document(r#"{"a": 1}"#, "Filter").await.unwrap(), doc! { "a": 1 });
        let id = ObjectId::parse_str("64b000000000000000000001").unwrap();
        let source = "{ _id: ObjectId('64b000000000000000000001'), n: { $gt: 1.5 } }";
        assert_eq!(expressions.document(source, "Filter").await.unwrap(), doc! { "_id": id, "n": { "$gt": 1.5 } });
        assert_eq!(expressions.value("NumberLong(5)", "Value").await.unwrap(), Bson::Int64(5));
        assert_eq!(expressions.documents("[{ a: 1 }]", "Documents").await.unwrap(), [doc! { "a": 1 }]);
    }

    #[tokio::test]
    async fn refuses_code_and_other_shapes() {
        let expressions = Expressions::default();
        for (source, message) in [
            ("{ $where: 'true' }", "Filter does not allow the executable MongoDB operator $where."),
            (r#"{"a": [{"$function": 1}]}"#, "Filter does not allow the executable MongoDB operator $function."),
            ("[]", "Filter must be a JSON object."),
        ] {
            assert_eq!(expressions.document(source, "Filter").await.unwrap_err().message, message);
        }
        let error = expressions.document("{ a: process.exit() }", "Filter").await.unwrap_err();
        assert_eq!(error.category, Category::Validation);
        assert!(strict_document("{a: 1}", "Index keys").unwrap_err().message.contains("not valid Extended JSON"));
    }
}

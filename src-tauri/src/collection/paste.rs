//! Prepare the entire paste before sending any inserts.
use mongodb::bson::{self, Bson, Document, doc, oid::ObjectId};
use serde_json::{Value, json};

use super::MAX_BULK_DOCUMENTS;
use crate::error::{AppError, Result};
use crate::expression::refuse_executable_operators;
use crate::mongo::{Namespace, Opened};

pub fn check_paste_size<'a>(sources: impl Iterator<Item = &'a str>) -> Result<()> {
    if sources.map(str::len).sum::<usize>() > 8 * 1024 * 1024 {
        return Err(AppError::validation("Paste up to 500 documents and 8 MiB at a time."));
    }
    Ok(())
}

pub async fn paste(server: &Opened, ns: &Namespace, sources: &[String], policy: &str) -> Result<Value> {
    if !(1..=MAX_BULK_DOCUMENTS).contains(&sources.len()) || !matches!(policy, "skip" | "newId") {
        return Err(AppError::validation("Invalid paste count or conflict choice."));
    }
    check_paste_size(sources.iter().map(String::as_str))?;
    let mut documents = Vec::with_capacity(sources.len());
    for (index, source) in sources.iter().enumerate() {
        let invalid = || AppError::validation(format!("Invalid Extended JSON document {}.", index + 1));
        let value = crate::ejson::parse(source).map_err(|_| invalid())?;
        refuse_executable_operators(&value, "Document")?;
        let Bson::Document(document) = value else { return Err(invalid()) };
        bson::to_vec(&document).map_err(|_| invalid())?;
        documents.push(document);
    }

    // Keep keyPattern from the server reply. A duplicate on any other index is a failure.
    let mut command = doc! { "insert": &ns.collection };
    if let Some(concern) = server.client.write_concern() {
        let concern = bson::to_document(concern).map_err(|_| AppError::validation("Invalid write concern."))?;
        if concern.get_i32("w") == Ok(0) || concern.get_i64("w") == Ok(0) {
            return Err(AppError::validation("Pasting requires acknowledged writes."));
        }
        command.insert("writeConcern", concern);
    }

    let insert = |document: Document| {
        let mut request = command.clone();
        request.insert("documents", vec![document]);
        async move {
            match server.command(&ns.database, request).await {
                Ok(reply) => classify(&reply),
                Err(error) => Outcome::Failed(error_message(error.code)),
            }
        }
    };

    let mut inserted = 0;
    let mut skipped = 0;
    let mut first_error = None;
    for (index, mut document) in documents.into_iter().enumerate() {
        let mut outcome = insert(document.clone()).await;
        if matches!(outcome, Outcome::DuplicateId) && document.contains_key("_id") {
            if policy == "skip" {
                skipped += 1;
                continue;
            }
            document.insert("_id", ObjectId::new());
            outcome = insert(document).await;
        }
        let message = match outcome {
            Outcome::Inserted => {
                inserted += 1;
                continue;
            }
            Outcome::DuplicateId => error_message(Some(11000)),
            Outcome::Failed(message) => message,
        };
        first_error.get_or_insert_with(|| format!("Document {}: {message}", index + 1));
    }
    Ok(json!({
        "requestedCount": sources.len(), "insertedCount": inserted, "skippedCount": skipped,
        "failedCount": sources.len() - inserted - skipped, "firstError": first_error,
    }))
}

enum Outcome {
    Inserted,
    DuplicateId,
    Failed(String),
}

fn classify(reply: &Document) -> Outcome {
    if let Some(error) = reply.get_array("writeErrors").ok().and_then(|list| list.first()).and_then(Bson::as_document) {
        let code = error.get_i32("code").ok().map(i64::from);
        if code == Some(11000)
            && error.get_document("keyPattern").is_ok_and(|keys| keys.len() == 1 && keys.contains_key("_id"))
        {
            return Outcome::DuplicateId;
        }
        return Outcome::Failed(error_message(code));
    }
    if !reply.contains_key("writeConcernError") && reply.get_i32("n") == Ok(1) {
        Outcome::Inserted
    } else {
        Outcome::Failed(error_message(None))
    }
}

// Server messages can contain values from the rejected document.
fn error_message(code: Option<i64>) -> String {
    match code {
        Some(11000) => "Duplicate key on a unique index (11000).".into(),
        Some(121) => "Document failed validation (121).".into(),
        Some(code) => format!("MongoDB rejected the insert (code {code})."),
        None => "Insert could not be confirmed. Check the collection before retrying.".into(),
    }
}

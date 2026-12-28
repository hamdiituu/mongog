//! Export, import and copying between connections.
use mongodb::bson::{Bson, doc};
use serde_json::{Value, json};

use super::{Answer, Ipc, OpenDialog, Payload, SaveDialog, list_length, located};
use crate::admin::file_error;
use crate::audit::AuditContext;
use crate::ejson::Mode;
use crate::error::{AppError, Category, Result};
use crate::export::{FileFormat, Request, Rows, default_filename, envelope_value};

/// Fields of the datasets that say what a transfer does, for the audit log.
const DATASET_DETAIL: [&str; 7] = [
    "sourceDatabase",
    "sourceCollection",
    "targetDatabase",
    "targetCollection",
    "filterSource",
    "conflictMode",
    "metadata",
];

impl Ipc {
    pub(super) fn job_request<'a>(&'a self, name: &'a str, payload: &'a Payload) -> Answer<'a> {
        Box::pin(async move {
            let transfers = &self.transfers;
            let target = payload.text("targetConnectionId");
            let job_id = payload.text("jobId");
            match name {
                "export:collection" => self.export_collection(payload).await,
                "export:query-result" => self.export_result(payload).await,
                "export:cancel" => Ok(json!({ "cancelled": self.exports.cancel(job_id) })),
                "data-transfer:select-files" => {
                    self.writable(target)?;
                    let files = self.dialogs.open(OpenDialog {
                        title: Some("Select CSV or Excel files"),
                        filters: vec![("CSV and Excel", &["csv", "xlsx"]), ("CSV", &["csv"]), ("Excel", &["xlsx"])],
                        multiple: true,
                    });
                    transfers.add_files(target, files.await).await
                }
                "data-transfer:preview-file" => {
                    let option = |name| payload.optional(name).map(str::to_owned);
                    transfers
                        .preview_file(target, payload.text("fileToken"), option("sheet"), option("delimiter"))
                        .await
                }
                "data-transfer:preview-collection" => {
                    let filter = payload.text("filterSource");
                    transfers.preview_collection(payload.connection(), &payload.namespace(), filter).await
                }
                "data-transfer:count-collection" => {
                    let filter = payload.text("filterSource");
                    transfers.count_collection(payload.connection(), &payload.namespace(), filter).await
                }
                "data-transfer:start-file-import" => {
                    self.writable(target)?;
                    let summary = format!("Import {} file dataset(s)", list_length(&payload.0["datasets"]));
                    let context = transfer_context(payload, "data-transfer.file-import", "file-import", summary);
                    let datasets = Payload(payload.0["datasets"].clone()).parse()?;
                    transfers.start_import(target, datasets, context).map(started)
                }
                "data-transfer:start-connection-copy" => {
                    let source = payload.text("sourceConnectionId");
                    self.writable(target)?;
                    self.supervisor.get(source).map_or(Ok(()), |runtime| runtime.assert_not_renaming())?;
                    if self.db.profile(source)?.is_none() {
                        return Err(AppError::not_found(format!("Source connection profile not found: {source}")));
                    }
                    let count = list_length(&payload.0["datasets"]);
                    let summary = format!("Copy {count} collection(s) without modifying the source");
                    let context =
                        transfer_context(payload, "data-transfer.connection-copy", "connection-copy", summary);
                    let datasets = Payload(payload.0["datasets"].clone()).parse()?;
                    transfers.start_copy(source, target, datasets, context).map(started)
                }
                "data-transfer:cancel" => Ok(json!({ "cancelled": transfers.cancel(job_id) })),
                "data-transfer:save-error-report" => {
                    let report = transfers.error_report(job_id)?;
                    let time = chrono::Utc::now().format("%Y-%m-%dT%H-%M-%S-%3fZ");
                    let dialog = SaveDialog {
                        title: Some("Save transfer error report"),
                        filename: format!("mongog_transfer_errors_{time}.csv"),
                        filter: Some(("CSV", "csv")),
                    };
                    let Some(path) = self.dialogs.save(dialog).await else { return Ok(json!({ "saved": false })) };
                    tokio::fs::write(path, report).await.map_err(|error| file_error("written", &error))?;
                    Ok(json!({ "saved": true }))
                }
                _ => Err(AppError::new(Category::Unknown, format!("No handler for IPC channel {name}"))),
            }
        })
    }

    async fn export_collection(&self, payload: &Payload) -> Result<Value> {
        let namespace = payload.namespace();
        let name = Some(namespace.collection.clone());
        let text = |name: &str| payload.optional(name).filter(|text| !text.is_empty()).map(str::to_owned);
        let rows = if payload.text("scope") == "current-page" {
            Rows::Page { cursor_id: payload.text("cursorId").into() }
        } else {
            Rows::Collection {
                namespace,
                filter: payload.text("filterEjson").into(),
                sort: text("sortEjson"),
                projection: text("projectionEjson"),
            }
        };
        let format = payload.text("format");
        let summary = format!("Export collection documents as {}", format.to_uppercase());
        let context = AuditContext::new("export", "export.documents", "read", summary)
            .detail(json!({ "format": format, "scope": payload.text("scope") }));
        self.export(payload, rows, name, context).await
    }

    async fn export_result(&self, payload: &Payload) -> Result<Value> {
        let result = &payload.0["result"];
        let mut collection = None;
        let rows = match result["kind"].as_str().unwrap_or_default() {
            "documents" => {
                let cursor_id = result["cursorId"].as_str().unwrap_or_default();
                let namespace = self.supervisor.get(payload.connection())?.cursor_namespace(cursor_id).await?;
                collection = namespace.strip_prefix(&format!("{}.", payload.text("database"))).map(str::to_owned);
                Rows::Page { cursor_id: cursor_id.into() }
            }
            "scalar" => Rows::Value(doc! { "$value": envelope_value(&result["value"])? }.into()),
            "command" => Rows::Value(envelope_value(&result["value"])?),
            _ => {
                let count = |name: &str| Bson::Int64(result[name].as_i64().unwrap_or(0));
                Rows::Value(Bson::from(doc! {
                    "op": result["op"].as_str().unwrap_or_default(),
                    "inserted": count("insertedCount"),
                    "matched": count("matchedCount"),
                    "modified": count("modifiedCount"),
                    "deleted": count("deletedCount"),
                    "upserted": count("upsertedCount"),
                }))
            }
        };
        let statement = payload.0["statementIndex"].as_u64().unwrap_or(0) + 1;
        let format = payload.text("format");
        let summary = format!("Export visible query result as {}", format.to_uppercase());
        let detail = json!({ "format": format, "scope": "current-page", "statement": statement });
        let context = AuditContext {
            collection: collection.clone(),
            ..AuditContext::new("export", "export.query-result", "read", summary).detail(detail)
        };
        let name = collection.or_else(|| Some(format!("query_statement_{statement}")));
        self.export(payload, rows, name, context).await
    }

    /// Ask for the destination and start the export.
    async fn export(
        &self,
        payload: &Payload,
        rows: Rows,
        name: Option<String>,
        context: AuditContext,
    ) -> Result<Value> {
        let runtime = self.supervisor.get(payload.connection())?;
        runtime.assert_not_renaming()?;
        let format: FileFormat = Payload(payload.0["format"].clone()).parse()?;
        let dialog = SaveDialog {
            title: Some("Export results"),
            filename: default_filename(payload.text("database"), &name.unwrap_or_default(), format),
            filter: Some((format.description(), format.extension())),
        };
        let Some(mut destination) = self.dialogs.save(dialog).await else {
            return Ok(json!({ "cancelled": true }));
        };
        let extension = destination.extension().map(|extension| extension.to_string_lossy().to_lowercase());
        if extension.as_deref() != Some(format.extension()) {
            destination.as_mut_os_string().push(format!(".{}", format.extension()));
        }
        let filename = destination.file_name().unwrap_or_default().to_string_lossy().into_owned();
        let columns = payload.0["columnOrder"].as_array().into_iter().flatten().filter_map(Value::as_str);
        let request = Request {
            rows,
            format,
            mode: Mode::parse(payload.text("bsonMode")),
            column_order: columns.map(str::to_owned).collect(),
            destination,
        };
        let job = self.exports.start(runtime, payload.connection(), request, located(payload, context))?;
        Ok(json!({ "cancelled": false, "jobId": job, "filename": filename }))
    }
}

fn started(job_id: String) -> Value {
    json!({ "jobId": job_id })
}

fn transfer_context(payload: &Payload, action: &'static str, kind: &str, summary: String) -> AuditContext {
    let dataset = |dataset: &Value| -> Value {
        let known = DATASET_DETAIL.iter().filter(|name| !dataset[**name].is_null());
        known.map(|name| ((*name).to_owned(), dataset[*name].clone())).collect()
    };
    let datasets: Vec<Value> = payload.0["datasets"].as_array().into_iter().flatten().map(dataset).collect();
    let mut detail = json!({ "kind": kind, "datasets": datasets });
    if let Some(source) = payload.optional("sourceConnectionId") {
        detail["sourceConnectionId"] = source.into();
    }
    AuditContext {
        connection_id: Some(payload.text("targetConnectionId").into()),
        ..AuditContext::new("data-transfer", action, "write", summary).detail(detail)
    }
}

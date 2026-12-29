//! Databases, collections, documents and administration.
use serde_json::{Value, json};

use super::{Answer, Ipc, OpenDialog, Payload, SaveDialog, affected, list_length, no_counts, results};
use crate::audit::AuditContext;
use crate::collection::{self, BulkChange, FindInput};
use crate::error::{AppError, Category, Result};
use crate::names::assert_database_name;
use crate::storage::FinishAudit;
use crate::util::now_ms;
use crate::{admin, database, maintenance, schema};

const SCHEMA_LIFETIME_MS: i64 = 5 * 60 * 1000;

fn administration(action: &'static str, class: &'static str, summary: impl Into<String>) -> AuditContext {
    AuditContext::new("administration", action, class, summary)
}

fn documents(action: &'static str, class: &'static str, summary: impl Into<String>) -> AuditContext {
    AuditContext::new("documents", action, class, summary)
}

fn stream(action: &'static str, class: &'static str, summary: &'static str) -> AuditContext {
    AuditContext::new("change-stream", action, class, summary)
}

/// The criteria of a query, for its audit entry.
fn criteria(payload: &Payload) -> Value {
    let mut detail = json!({ "filter": payload.text("filterEjson") });
    for (name, field) in [("sort", "sortEjson"), ("projection", "projectionEjson")] {
        if let Some(text) = payload.optional(field) {
            detail[name] = text.into();
        }
    }
    detail
}

fn one(_: &Value) -> FinishAudit {
    affected(&json!(1))
}

fn bulk_outcome(result: &Value, count: &str, action: &str) -> FinishAudit {
    let mut outcome = affected(&result[count]);
    if result["failedCount"].as_i64().unwrap_or(0) > 0 {
        let (failed, requested) = (&result["failedCount"], &result["requestedCount"]);
        outcome.status = "error";
        outcome.error_category = Some("BulkPartialFailure".into());
        outcome.error_message = Some(format!("{failed} of {requested} bulk {action} items failed."));
    }
    outcome
}

impl Ipc {
    pub(super) fn document_request<'a>(&'a self, name: &'a str, payload: &'a Payload) -> Answer<'a> {
        Box::pin(async move {
            let id = payload.connection();
            let namespace = payload.namespace();
            let (database, collection) = (namespace.database.as_str(), namespace.collection.as_str());
            let expressions = &*self.expressions;
            match name {
                "list-databases" => {
                    let list = async {
                        let runtime = self.supervisor.get(id)?;
                        runtime.work(database::list_databases(&runtime.server)).await
                    };
                    let context = administration("database.list", "background", "List databases");
                    self.audited(payload, context, list, |list| results(list_length(list))).await
                }
                "list-collections" => {
                    let list = async {
                        let runtime = self.supervisor.get(id)?;
                        runtime.work(database::list_collections(&runtime.server, database)).await
                    };
                    let context = administration("collection.list", "background", "List collections");
                    self.audited(payload, context, list, |list| results(list_length(list))).await
                }
                "collection:find" => {
                    let context = documents("documents.find", "read", "Find collection documents");
                    let find = self.find(payload);
                    let count = |page: &Value| results(list_length(&page["documents"]));
                    self.audited(payload, context.detail(criteria(payload)), find, count).await
                }
                "collection:count" => self.count(payload).await,
                "collection:paste" => {
                    let sources = texts(&payload.0["documentsEjson"]);
                    let policy = payload.text("onDuplicateId");
                    let context = documents("documents.paste", "write", "Paste documents")
                        .detail(json!({ "requestedCount": sources.len(), "onDuplicateId": policy }));
                    let paste = async {
                        let runtime = self.writable(id)?;
                        runtime.work(collection::paste(&runtime.server, &namespace, &sources, policy)).await
                    };
                    let outcome = |result: &Value| bulk_outcome(result, "insertedCount", "paste");
                    self.audited(payload, context, paste, outcome).await
                }
                "collection:insert" => {
                    let insert = async {
                        let (runtime, document) = (self.writable(id)?, payload.text("documentEjson"));
                        runtime.work(collection::insert(&runtime.server, expressions, &namespace, document)).await
                    };
                    self.audited(payload, documents("documents.insert", "write", "Insert document"), insert, one).await
                }
                "collection:replace" => {
                    let (original, document) = (payload.text("originalDocumentEjson"), payload.text("documentEjson"));
                    let replace = async {
                        let runtime = self.writable(id)?;
                        let server = &runtime.server;
                        runtime.work(collection::replace(server, expressions, &namespace, original, document)).await
                    };
                    let changed = |result: &Value| affected(&result["modifiedCount"]);
                    self.audited(payload, documents("documents.replace", "write", "Replace document"), replace, changed)
                        .await
                }
                "collection:delete" => {
                    let delete = async {
                        let (runtime, original) = (self.writable(id)?, payload.text("originalDocumentEjson"));
                        runtime.work(collection::delete(&runtime.server, expressions, &namespace, original)).await
                    };
                    let deleted = |result: &Value| affected(&result["deletedCount"]);
                    self.audited(payload, documents("documents.delete", "write", "Delete document"), delete, deleted)
                        .await
                }
                "collection:bulk-update" => self.bulk_update(payload).await,
                "collection:bulk-delete" => self.bulk_delete(payload).await,
                "collection:rename" => {
                    let new_name = payload.text("newName");
                    let context =
                        documents("collection.rename", "write", format!("Rename collection to \"{new_name}\""));
                    let rename = async {
                        let runtime = self.writable(id)?;
                        let renamed = runtime.work(collection::rename(&runtime.server, &namespace, new_name)).await?;
                        self.db.rename_saved_collection(id, database, collection, new_name)?;
                        Ok(renamed)
                    };
                    self.audited(payload, context, rename, one).await
                }
                "collection:drop" => {
                    let drop = async {
                        let runtime = self.writable(id)?;
                        runtime.work(collection::drop(&runtime.server, &namespace)).await
                    };
                    self.audited(payload, documents("collection.drop", "write", "Drop collection"), drop, one).await
                }
                "database:create" => {
                    let summary = format!("Create database \"{database}\" with its first collection");
                    let create = async {
                        let runtime = self.writable(id)?;
                        runtime.work(database::create(&runtime.server, database, collection)).await
                    };
                    self.audited(payload, documents("database.create", "write", summary), create, one).await
                }
                "database:rename-start" => {
                    let target = payload.text("newDatabase");
                    self.assert_writable_profile(id)?;
                    assert_database_name(database)?;
                    assert_database_name(target)?;
                    let summary = format!("Rename database \"{database}\" to \"{target}\"");
                    let context =
                        documents("database.rename", "write", summary).detail(json!({ "targetDatabase": target }));
                    let context = super::located(payload, context);
                    let job = self.renames.start(self.supervisor.get(id)?, id, database, target, context)?;
                    Ok(json!({ "jobId": job }))
                }
                "database:drop" => {
                    let drop = async {
                        let runtime = self.writable(id)?;
                        runtime.work(database::drop(&runtime.server, database)).await
                    };
                    self.audited(payload, documents("database.drop", "write", "Drop database"), drop, one).await
                }
                "sample-schema" => {
                    let sample = async {
                        let (runtime, size) = (self.supervisor.get(id)?, payload.0["sampleSize"].as_i64());
                        let mut sample = runtime.work(schema::sample(&runtime.server, &namespace, size)).await?;
                        sample["connectionId"] = id.into();
                        sample["database"] = database.into();
                        sample["collection"] = collection.into();
                        sample["takenAt"] = now_ms().into();
                        sample["ttlMs"] = SCHEMA_LIFETIME_MS.into();
                        sample["inferred"] = true.into();
                        Ok(sample)
                    };
                    let context =
                        AuditContext::new("schema", "schema.sample", "background", "Sample collection schema");
                    let count = |sample: &Value| results(sample["sampledCount"].as_u64().unwrap_or(0) as usize);
                    self.audited(payload, context, sample, count).await
                }
                _ => self.admin_request(name, payload).await,
            }
        })
    }

    async fn find(&self, payload: &Payload) -> Result<Value> {
        let runtime = self.supervisor.get(payload.connection())?;
        let input: FindInput = payload.parse()?;
        let read = collection::find_page(&runtime.server, &self.expressions, &input, Some(self.query_timeout_ms()));
        let (page, more) = runtime.work(runtime.fetch(payload.text("operationId"), read)).await?;
        let namespace = format!("{}.{}", input.namespace.database, input.namespace.collection);
        let mut reply = runtime.pages.insert(payload.text("tabId"), namespace, page, more);
        reply["pageIndex"] = (input.skip / input.page_size).into();
        reply["pageSize"] = input.page_size.into();
        reply["skip"] = input.skip.into();
        Ok(reply)
    }

    async fn count(&self, payload: &Payload) -> Result<Value> {
        let filter = payload.text("filterEjson");
        let context =
            documents("documents.count", "read", "Count matching documents").detail(json!({ "filter": filter }));
        let count = async {
            let runtime = self.supervisor.get(payload.connection())?;
            let limit = Some(self.query_timeout_ms());
            let namespace = payload.namespace();
            runtime.work(collection::count(&runtime.server, &self.expressions, &namespace, filter, limit)).await
        };
        let counted = |result: &Value| results(result["count"].as_u64().unwrap_or(0) as usize);
        self.audited(payload, context, count, counted).await
    }

    async fn bulk_delete(&self, payload: &Payload) -> Result<Value> {
        let originals = texts(&payload.0["originalDocumentsEjson"]);
        let context = documents("documents.bulk-delete", "write", "Bulk delete selected documents")
            .detail(json!({ "requestedCount": originals.len() }));
        let delete = async {
            let runtime = self.writable(payload.connection())?;
            let namespace = payload.namespace();
            runtime.work(collection::bulk_delete(&runtime.server, &self.expressions, &namespace, &originals)).await
        };
        let outcome = |result: &Value| bulk_outcome(result, "deletedCount", "delete");
        self.audited(payload, context, delete, outcome).await
    }

    async fn bulk_update(&self, payload: &Payload) -> Result<Value> {
        let change = &payload.0["change"];
        let mut detail =
            json!({ "mode": change["kind"], "requestedCount": list_length(&payload.0["originalDocumentsEjson"]) });
        if change["kind"] == "field" {
            detail["fieldPath"] = change["path"].clone();
            detail["fieldOperation"] = change["operation"].clone();
        }
        let context = documents("documents.bulk-update", "write", "Bulk update selected documents").detail(detail);
        let update = async {
            let runtime = self.writable(payload.connection())?;
            let change: BulkChange = Payload(change.clone()).parse()?;
            let originals = texts(&payload.0["originalDocumentsEjson"]);
            let namespace = payload.namespace();
            let update = collection::bulk_update(&runtime.server, &self.expressions, &namespace, &originals, &change);
            runtime.work(update).await
        };
        let outcome = |result: &Value| FinishAudit {
            result_count: result["matchedCount"].as_i64(),
            ..bulk_outcome(result, "modifiedCount", "update")
        };
        self.audited(payload, context, update, outcome).await
    }

    async fn admin_request(&self, name: &str, payload: &Payload) -> Result<Value> {
        let id = payload.connection();
        let namespace = payload.namespace();
        match name {
            "collection:create" => {
                let operation = async {
                    let runtime = self.writable(id)?;
                    runtime
                        .work(maintenance::create(
                            &runtime.server,
                            &namespace,
                            payload.text("optionsEjson"),
                            payload.optional("viewOn").map(|source| (source, payload.text("pipelineEjson"))),
                        ))
                        .await
                };
                let context = administration("collection.create", "write", "Create collection");
                self.audited(payload, context, operation, one).await
            }
            "collection:empty" => {
                let operation = async {
                    let runtime = self.writable(id)?;
                    runtime.work(maintenance::empty_collection(&runtime.server, &namespace)).await
                };
                let context = administration("collection.empty", "write", "Empty collection");
                self.audited(payload, context, operation, |value| affected(&value["deletedCount"])).await
            }
            "database:empty" => {
                let operation = async {
                    let runtime = self.writable(id)?;
                    runtime.work(maintenance::empty_database(&runtime.server, &namespace.database)).await
                };
                let context = administration("database.empty", "write", "Empty database");
                self.audited(payload, context, operation, |value| {
                    let mut outcome = affected(&value["deletedCount"]);
                    let failed = value["failedCount"].as_u64().unwrap_or_default();
                    if failed > 0 {
                        outcome.status = "error";
                        outcome.error_category = Some("BulkPartialFailure".into());
                        outcome.error_message = Some(format!("{failed} collections failed to empty."));
                    }
                    outcome
                })
                .await
            }
            "collection:duplicate" => {
                let operation = async {
                    let runtime = self.writable(id)?;
                    runtime
                        .work(maintenance::duplicate(
                            &runtime.server,
                            &namespace,
                            payload.text("newName"),
                            payload.0["copyDocuments"] == true,
                        ))
                        .await
                };
                let context = administration(
                    "collection.duplicate",
                    "write",
                    format!("Duplicate collection to \"{}\"", payload.text("newName")),
                );
                self.audited(payload, context, operation, one).await
            }
            "collection:properties" => {
                let operation = async {
                    let runtime = self.supervisor.get(id)?;
                    runtime.work(maintenance::properties(&runtime.server, &namespace)).await
                };
                let context = administration("collection.properties", "admin", "Read collection properties");
                self.audited(payload, context, operation, no_counts).await
            }
            "database:stats" => {
                let operation = async {
                    let runtime = self.supervisor.get(id)?;
                    runtime.work(maintenance::database_stats(&runtime.server, &namespace.database)).await
                };
                let context = administration("database.stats", "admin", "Read database statistics");
                self.audited(payload, context, operation, no_counts).await
            }
            "collection:validation" => {
                let operation = async {
                    let runtime = self.writable(id)?;
                    runtime
                        .work(maintenance::set_validation(
                            &runtime.server,
                            &namespace,
                            payload.text("validatorEjson"),
                            payload.text("validationLevel"),
                            payload.text("validationAction"),
                        ))
                        .await
                };
                let context = administration("collection.validation", "write", "Update collection validation");
                self.audited(payload, context, operation, one).await
            }
            "view:update" => {
                let operation = async {
                    let runtime = self.writable(id)?;
                    runtime
                        .work(maintenance::update_view(
                            &runtime.server,
                            &namespace,
                            payload.text("viewOn"),
                            payload.text("pipelineEjson"),
                        ))
                        .await
                };
                let context = administration("view.update", "write", "Update view");
                self.audited(payload, context, operation, one).await
            }
            "index:hidden" => {
                let operation = async {
                    let runtime = self.writable(id)?;
                    runtime
                        .work(maintenance::set_index_hidden(
                            &runtime.server,
                            &namespace,
                            payload.text("name"),
                            payload.0["hidden"] == true,
                        ))
                        .await
                };
                let context = administration(
                    "index.hidden",
                    "write",
                    format!(
                        "{} index \"{}\"",
                        if payload.0["hidden"] == true { "Hide" } else { "Unhide" },
                        payload.text("name")
                    ),
                );
                self.audited(payload, context, operation, one).await
            }
            "index:list" => {
                let list = async {
                    let runtime = self.supervisor.get(id)?;
                    runtime.work(admin::list_indexes(&runtime.server, &namespace)).await
                };
                let context = administration("index.list", "admin", "List collection indexes");
                self.audited(payload, context, list, |list| results(list_length(list))).await
            }
            "index:create" => {
                let named = payload.optional("name").map(|name| format!(" \"{name}\"")).unwrap_or_default();
                let mut detail = json!({ "keys": payload.text("keysEjson") });
                if let Some(filter) = payload.optional("partialFilterEjson") {
                    detail["partialFilter"] = filter.into();
                }
                let context = administration("index.create", "write", format!("Create index{named}")).detail(detail);
                let create = async {
                    let runtime = self.writable(id)?;
                    runtime.work(admin::create_index(&runtime.server, &payload.parse()?)).await
                };
                self.audited(payload, context, create, one).await
            }
            "index:drop" => {
                let index = payload.text("name");
                let drop = async {
                    let runtime = self.writable(id)?;
                    runtime.work(admin::drop_index(&runtime.server, &namespace, index)).await
                };
                let context = administration("index.drop", "write", format!("Drop index \"{index}\""));
                self.audited(payload, context, drop, one).await
            }
            "explain" => {
                let summary = format!("Explain query ({})", payload.text("verbosity"));
                let context = administration("query.explain", "admin", summary).detail(criteria(payload));
                let explain = async {
                    let runtime = self.supervisor.get(id)?;
                    runtime.work(admin::explain(&runtime.server, &payload.parse()?)).await
                };
                self.audited(payload, context, explain, no_counts).await
            }
            "global-search" => {
                let context = administration("global-search.execute", "read", "Search database collections")
                    .detail(json!({ "search": payload.text("text") }));
                let search = async {
                    let runtime = self.supervisor.get(id)?;
                    runtime.work(admin::global_search(&runtime.server, &payload.parse()?)).await
                };
                self.audited(payload, context, search, |found| results(list_length(&found["matches"]))).await
            }
            "change:start" => {
                let context = stream("change-stream.start", "admin", "Start change stream").detail(json!({
                    "pipeline": payload.text("pipelineEjson"), "fullDocument": payload.text("fullDocument"),
                }));
                let start = async {
                    let runtime = self.supervisor.get(id)?;
                    runtime.work(runtime.start_stream(&payload.parse()?)).await
                };
                self.audited(payload, context, start, no_counts).await
            }
            "change:poll" => {
                let poll = async {
                    let runtime = self.supervisor.get(id)?;
                    let limit = payload.0["maxEvents"].as_u64().unwrap_or(50) as usize;
                    runtime.work(runtime.poll_stream(payload.text("streamId"), limit)).await
                };
                let context = stream("change-stream.poll", "background", "Poll change stream");
                self.audited(payload, context, poll, |poll| results(list_length(&poll["events"]))).await
            }
            "change:close" => {
                let close = async {
                    if let Ok(runtime) = self.supervisor.get(id) {
                        runtime.close_stream(payload.text("streamId"));
                    }
                    Ok(Value::Null)
                };
                let context = stream("change-stream.close", "admin", "Close change stream");
                self.audited(payload, context, close, no_counts).await
            }
            _ => self.file_request(name, payload).await,
        }
    }

    async fn file_request(&self, name: &str, payload: &Payload) -> Result<Value> {
        let id = payload.connection();
        let (database, bucket) = (payload.text("database"), payload.text("bucketName"));
        let context = |action, class, summary: &str| AuditContext {
            collection: Some(format!("{bucket}.files")),
            ..AuditContext::new("gridfs", action, class, summary)
        };
        let cancelled = || Ok(json!({ "cancelled": true }));
        match name {
            "gridfs:list" => {
                let list = async {
                    let runtime = self.supervisor.get(id)?;
                    let limit = payload.0["limit"].as_i64().unwrap_or(200);
                    runtime.work(admin::list_files(&runtime.server, database, bucket, limit)).await
                };
                let context = context("gridfs.list", "read", "List GridFS files");
                self.audited(payload, context, list, |list| results(list_length(list))).await
            }
            "gridfs:upload" => {
                self.writable(id)?;
                let files = self.dialogs.open(OpenDialog::default()).await;
                let Some(path) = files.first() else { return cancelled() };
                let upload = async {
                    let runtime = self.writable(id)?;
                    let metadata = payload.optional("metadataEjson");
                    let upload = admin::upload_file(&runtime.server, database, bucket, path, metadata);
                    Ok(json!({ "cancelled": false, "value": runtime.work(upload).await? }))
                };
                self.audited(payload, context("gridfs.upload", "write", "Upload GridFS file"), upload, one).await
            }
            "gridfs:download" => {
                // A stored name is not to be trusted as a path.
                let filename = payload.text("filename").rsplit(['/', '\\']).next().unwrap_or_default().to_owned();
                let dialog = SaveDialog { title: None, filename, filter: None };
                let Some(path) = self.dialogs.save(dialog).await else { return cancelled() };
                let download = async {
                    let runtime = self.supervisor.get(id)?;
                    let file = payload.text("idEjson");
                    let download = admin::download_file(&runtime.server, database, bucket, file, &path);
                    Ok(json!({ "cancelled": false, "value": runtime.work(download).await? }))
                };
                let context = context("gridfs.download", "read", "Download GridFS file");
                self.audited(payload, context, download, |_: &Value| results(1)).await
            }
            "gridfs:delete" => {
                let delete = async {
                    let runtime = self.writable(id)?;
                    let file = payload.text("idEjson");
                    runtime.work(admin::delete_file(&runtime.server, database, bucket, file)).await
                };
                self.audited(payload, context("gridfs.delete", "write", "Delete GridFS file"), delete, one).await
            }
            _ => Err(AppError::new(Category::Unknown, format!("No handler for IPC channel {name}"))),
        }
    }
}

fn texts(list: &Value) -> Vec<String> {
    list.as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect()
}

//! Background jobs that write many documents: file import and copying
//! collections between connections. The source of a copy is only read.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use mongodb::bson::{self, Bson, Document, doc};
use mongodb::error::ErrorKind;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::audit::{AuditContext, AuditService, category_name};
use crate::ejson;
use crate::error::{AppError, Category, Result};
use crate::export::csv_cell;
use crate::expression::Expressions;
use crate::mongo::{Namespace, Opened, within};
use crate::runtime::{JobKind, Runtime};
use crate::storage::FinishAudit;
use crate::supervisor::{Emit, Supervisor};
use crate::table_file::{self, Mapping, Row, Source, map_row};
use crate::util::{Cancel, new_id, now_ms};

pub const PROGRESS_EVENT: &str = "mongog:event:data-job-progress";
const MAX_BATCH_DOCUMENTS: usize = 500;
const MAX_BATCH_BYTES: usize = 8 * 1024 * 1024;
const FILE_TOKEN_LIFETIME: Duration = Duration::from_secs(30 * 60);
const PREVIEW_DOCUMENTS: usize = 20;
const PREVIEW_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ConflictMode {
    InsertStop,
    InsertSkip,
    ReplaceUpsert,
    MergeUpsert,
}

/// How a dataset is written to its target.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteOptions {
    target_database: String,
    target_collection: String,
    conflict_mode: ConflictMode,
    row_error_policy: String,
    upsert_fields: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportDataset {
    file_token: String,
    sheet: Option<String>,
    delimiter: Option<String>,
    mappings: Vec<Mapping>,
    empty_cell_policy: String,
    #[serde(flatten)]
    write: WriteOptions,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MetadataSelection {
    collection_options: bool,
    validation_rules: bool,
    indexes: bool,
    recreate_conflicting_indexes: bool,
    replace_target_validator: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyDataset {
    source_database: String,
    source_collection: String,
    filter_source: String,
    metadata: MetadataSelection,
    #[serde(flatten)]
    write: WriteOptions,
}

impl WriteOptions {
    fn target(&self) -> Namespace {
        Namespace { database: self.target_database.clone(), collection: self.target_collection.clone() }
    }

    fn label(&self) -> String {
        format!("{}.{}", self.target_database, self.target_collection)
    }
}

impl CopyDataset {
    fn source(&self) -> Namespace {
        Namespace { database: self.source_database.clone(), collection: self.source_collection.clone() }
    }
}

struct SelectedFile {
    path: PathBuf,
    connection_id: String,
    expires: Instant,
}

#[derive(Default, Clone, Serialize)]
struct Counts {
    inserted: usize,
    updated: usize,
    skipped: usize,
    errors: usize,
}

struct ReportEntry {
    dataset: usize,
    /// The row number in a file or the `_id` of a copied document.
    source: String,
    category: String,
    message: String,
}

#[derive(Default)]
struct JobState {
    rows_read: usize,
    /// Counts per dataset that was started.
    datasets: Vec<Counts>,
    report: Vec<ReportEntry>,
}

struct Job {
    id: String,
    kind: &'static str,
    connection_ids: Vec<String>,
    /// Source and target of every dataset.
    names: Vec<(String, String)>,
    started_at: i64,
    cancel: Cancel,
    emit: Emit,
    state: Mutex<JobState>,
}

pub struct Transfers {
    supervisor: Arc<Supervisor>,
    expressions: Arc<Expressions>,
    audit: Arc<AuditService>,
    emit: Emit,
    files: Mutex<HashMap<String, SelectedFile>>,
    jobs: Mutex<HashMap<String, Arc<Job>>>,
}

impl Job {
    fn state(&self) -> MutexGuard<'_, JobState> {
        self.state.lock().unwrap()
    }

    fn event(&self, status: &str, phase: &str, message: Option<&str>) {
        let state = self.state();
        let index = state.datasets.len().saturating_sub(1);
        let mut totals = Counts::default();
        for counts in &state.datasets {
            totals.inserted += counts.inserted;
            totals.updated += counts.updated;
            totals.skipped += counts.skipped;
            totals.errors += counts.errors;
        }
        let mut event = json!(totals);
        let fields = json!({
            "jobId": self.id, "kind": self.kind, "status": status, "phase": phase,
            "connectionIds": self.connection_ids, "datasetIndex": index, "datasetCount": self.names.len(),
            "datasetName": self.names[index].0, "rowsRead": state.rows_read, "hasErrorReport": !state.report.is_empty(),
        });
        extend(&mut event, &fields);
        if let Some(message) = message {
            event["message"] = message.into();
        }
        if phase == "finalizing" {
            let mut summary = json!(totals);
            if status == "failed" {
                summary["errors"] = totals.errors.max(1).into();
            }
            let datasets = state.datasets.iter().zip(&self.names).map(|(counts, (source, target))| {
                let mut dataset = json!({ "source": source, "target": target });
                extend(&mut dataset, &json!(counts));
                dataset
            });
            let fields = json!({
                "jobId": self.id, "kind": self.kind, "status": status, "startedAt": self.started_at,
                "completedAt": now_ms(), "datasets": datasets.collect::<Vec<_>>(),
            });
            extend(&mut summary, &fields);
            event["summary"] = summary;
        }
        drop(state);
        (self.emit)(PROGRESS_EVENT, event);
    }

    fn row_error(&self, source: String, error: &AppError, skipped: bool) {
        let mut state = self.state();
        let dataset = state.datasets.len() - 1;
        state.datasets[dataset].errors += 1;
        state.datasets[dataset].skipped += usize::from(skipped);
        let (category, message) = (category_name(error.category), error.clone().redacted().message);
        state.report.push(ReportEntry { dataset, source, category, message });
    }

    /// Write a batch and count its outcome. `sources` names each document in the
    /// error report.
    async fn write(&self, target: &Target<'_>, batch: &mut Batch) -> Result<()> {
        if batch.documents.is_empty() {
            return Ok(());
        }
        self.cancel.check()?;
        let Batch { documents, sources, .. } = std::mem::take(batch);
        let written = target.write(documents).await?;
        {
            let mut state = self.state();
            let counts = state.datasets.last_mut().expect("a dataset was started");
            counts.inserted += written.inserted;
            counts.updated += written.updated;
            counts.skipped += written.skipped;
        }
        let stops = target.stops_on_error();
        for (index, error) in &written.errors {
            self.row_error(sources.get(*index).cloned().unwrap_or_default(), error, !stops);
        }
        self.event("running", "writing", None);
        match written.errors.into_iter().next() {
            Some((_, error)) if stops => Err(error),
            _ => Ok(()),
        }
    }
}

fn extend(target: &mut Value, fields: &Value) {
    if let (Some(target), Some(fields)) = (target.as_object_mut(), fields.as_object()) {
        target.extend(fields.clone());
    }
}

#[derive(Default)]
struct Batch {
    documents: Vec<Document>,
    sources: Vec<String>,
    bytes: usize,
}

impl Batch {
    fn has_room(&self, bytes: usize) -> bool {
        self.documents.is_empty()
            || (self.documents.len() < MAX_BATCH_DOCUMENTS && self.bytes + bytes <= MAX_BATCH_BYTES)
    }

    fn push(&mut self, document: Document, source: String, bytes: usize) {
        self.documents.push(document);
        self.sources.push(source);
        self.bytes += bytes;
    }
}

struct Target<'a> {
    server: &'a Opened,
    namespace: Namespace,
    options: &'a WriteOptions,
}

#[derive(Default)]
struct Written {
    inserted: usize,
    updated: usize,
    skipped: usize,
    errors: Vec<(usize, AppError)>,
}

impl<'a> Target<'a> {
    async fn open(server: &'a Opened, options: &'a WriteOptions) -> Result<Self> {
        let target = Self { server, namespace: options.target(), options };
        target.assert_usable_key().await?;
        Ok(target)
    }

    fn stops_on_error(&self) -> bool {
        self.options.conflict_mode == ConflictMode::InsertStop || self.options.row_error_policy == "stop"
    }

    /// Any key but `_id` needs a unique index, or an upsert could match several
    /// documents.
    async fn assert_usable_key(&self) -> Result<()> {
        let fields = &self.options.upsert_fields;
        if fields == &["_id"] {
            return Ok(());
        }
        let Some(indexes) = read_indexes(self.server, &self.namespace).await? else {
            return Err(AppError::validation("A non-_id upsert key requires an existing matching unique index."));
        };
        let matches = |index: &Document| {
            index.get_bool("unique") == Ok(true)
                && index.get_document("key").is_ok_and(|key| key.keys().eq(fields.iter()))
        };
        if indexes.iter().any(matches) {
            return Ok(());
        }
        Err(AppError::validation(format!("No unique target index exactly matches: {}.", fields.join(", "))))
    }

    async fn write(&self, documents: Vec<Document>) -> Result<Written> {
        match self.options.conflict_mode {
            ConflictMode::InsertStop | ConflictMode::InsertSkip => self.insert(documents).await,
            ConflictMode::ReplaceUpsert | ConflictMode::MergeUpsert => self.upsert(documents).await,
        }
    }

    async fn insert(&self, documents: Vec<Document>) -> Result<Written> {
        let ordered = self.options.conflict_mode == ConflictMode::InsertStop;
        let total = documents.len();
        let collection = self.server.collection(&self.namespace);
        let insert = collection.insert_many(documents).ordered(ordered);
        // Two layers: the outer one is the time budget, the inner one the driver.
        let result = within(self.server.timeout_ms, async { Ok(insert.await) }).await?;
        let Err(error) = result else { return Ok(Written { inserted: total, ..Default::default() }) };
        let ErrorKind::InsertMany(failed) = error.kind.as_ref() else { return Err(error.into()) };
        let Some(errors) = failed.write_errors.as_ref().filter(|errors| !errors.is_empty()) else {
            return Err(error.into());
        };
        let mut written = Written { inserted: total - errors.len(), ..Default::default() };
        if ordered {
            written.inserted = errors[0].index;
        }
        for error in errors {
            written.reject(error.index, error.code, &error.message, !ordered);
        }
        Ok(written)
    }

    async fn upsert(&self, documents: Vec<Document>) -> Result<Written> {
        let merge = self.options.conflict_mode == ConflictMode::MergeUpsert;
        let mut updates = Vec::with_capacity(documents.len());
        for mut document in documents {
            let filter = self.key_filter(&document)?;
            let update = if merge {
                let id = document.remove("_id");
                let mut update = doc! { "$set": document };
                if let Some(id) = id {
                    update.insert("$setOnInsert", doc! { "_id": id });
                }
                update
            } else {
                document
            };
            updates.push(doc! { "q": filter, "u": update, "upsert": true });
        }
        let mut command = doc! { "update": &self.namespace.collection, "updates": updates, "ordered": false };
        if let Some(concern) = self.server.client.write_concern().and_then(|concern| bson::to_bson(concern).ok()) {
            command.insert("writeConcern", concern);
        }
        let reply = self.server.command(&self.namespace.database, command).await?;
        if let Ok(concern) = reply.get_document("writeConcernError") {
            let message = concern.get_str("errmsg").unwrap_or("Write concern failed.");
            return Err(AppError::new(Category::MongoDBCommand, message));
        }
        let count = |name: &str| reply.get(name).and_then(bson_number).unwrap_or(0);
        let inserted = reply.get_array("upserted").map_or(0, Vec::len);
        let mut written = Written { inserted, updated: count("nModified"), ..Default::default() };
        for error in reply.get_array("writeErrors").into_iter().flatten().filter_map(Bson::as_document) {
            let number = |name: &str| error.get(name).and_then(bson_number).unwrap_or(0);
            let message = error.get_str("errmsg").unwrap_or("MongoDB write failed.");
            written.reject(number("index"), number("code") as i32, message, false);
        }
        Ok(written)
    }

    fn key_filter(&self, document: &Document) -> Result<Document> {
        let mut filter = Document::new();
        for field in &self.options.upsert_fields {
            let value = path_value(document, field).ok_or_else(|| {
                AppError::validation(format!("Upsert key \"{field}\" is missing from a source document."))
            })?;
            filter.insert(field, doc! { "$eq": value.clone() });
        }
        Ok(filter)
    }
}

fn path_value<'a>(document: &'a Document, path: &str) -> Option<&'a Bson> {
    match path.split_once('.') {
        None => document.get(path),
        Some((first, rest)) => path_value(document.get_document(first).ok()?, rest),
    }
}

fn bson_number(value: &Bson) -> Option<usize> {
    match value {
        Bson::Int32(value) => usize::try_from(*value).ok(),
        Bson::Int64(value) => usize::try_from(*value).ok(),
        Bson::Double(value) => Some(*value as usize),
        _ => None,
    }
}

impl Written {
    fn reject(&mut self, index: usize, code: i32, message: &str, skip_duplicates: bool) {
        let duplicate = code == 11000;
        if duplicate && skip_duplicates {
            self.skipped += 1;
        } else if duplicate {
            let error = AppError::new(Category::DuplicateKey, "Duplicate key; row was not written.");
            self.errors.push((index, error));
        } else {
            self.errors.push((index, AppError::new(Category::MongoDBCommand, message)));
        }
    }
}

/// `None` when the collection does not exist.
async fn collection_info(server: &Opened, namespace: &Namespace) -> Result<Option<Document>> {
    let command = doc! { "listCollections": 1, "filter": { "name": &namespace.collection } };
    let reply = server.command(&namespace.database, command).await?;
    Ok(first_batch(&reply).next().cloned())
}

async fn read_indexes(server: &Opened, namespace: &Namespace) -> Result<Option<Vec<Document>>> {
    if collection_info(server, namespace).await?.is_none() {
        return Ok(None);
    }
    // A collection has at most 64 indexes, which fit in the first batch.
    let command = doc! { "listIndexes": &namespace.collection, "cursor": { "batchSize": 1000 } };
    let reply = server.command(&namespace.database, command).await?;
    Ok(Some(first_batch(&reply).cloned().collect()))
}

fn first_batch(reply: &Document) -> impl Iterator<Item = &Document> {
    let batch = reply.get_document("cursor").and_then(|cursor| cursor.get_array("firstBatch"));
    batch.into_iter().flatten().filter_map(Bson::as_document)
}

const STORAGE_OPTIONS: [&str; 7] =
    ["capped", "size", "max", "timeseries", "expireAfterSeconds", "clusteredIndex", "collation"];
const VALIDATION_OPTIONS: [&str; 3] = ["validator", "validationLevel", "validationAction"];

/// Create the target collection like the source, or adjust its validator when
/// the user allowed that.
async fn prepare_target(
    server: &Opened,
    target: &Namespace,
    source: &Document,
    selection: &MetadataSelection,
) -> Result<()> {
    let options = source.get_document("options").cloned().unwrap_or_default();
    if collection_info(server, target).await?.is_none() {
        let mut command = doc! { "create": &target.collection };
        let storage = STORAGE_OPTIONS.iter().filter(|_| selection.collection_options);
        for name in storage.chain(VALIDATION_OPTIONS.iter().filter(|_| selection.validation_rules)) {
            if let Some(value) = options.get(name) {
                command.insert(*name, value.clone());
            }
        }
        server.command(&target.database, command).await?;
    } else if selection.validation_rules && selection.replace_target_validator {
        let option = |name: &str, default: Bson| options.get(name).cloned().unwrap_or(default);
        let command = doc! {
            "collMod": &target.collection,
            "validator": option("validator", Document::new().into()),
            "validationLevel": option("validationLevel", "strict".into()),
            "validationAction": option("validationAction", "error".into()),
        };
        server.command(&target.database, command).await?;
    }
    Ok(())
}

async fn copy_indexes(server: &Opened, target: &Namespace, source: Vec<Document>, recreate: bool) -> Result<()> {
    let existing = read_indexes(server, target).await?.unwrap_or_default();
    let comparable = |index: &Document| {
        let mut index = index.clone();
        index.remove("v");
        index.remove("ns");
        ejson::compact(&index.into())
    };
    for mut index in source {
        let name = index.get_str("name").unwrap_or_default().to_owned();
        if name == "_id_" {
            continue;
        }
        if let Some(present) = existing.iter().find(|present| present.get_str("name") == Ok(&name)) {
            if comparable(present) == comparable(&index) {
                continue;
            }
            if !recreate {
                return Err(AppError::validation(format!("Target index \"{name}\" has a different definition.")));
            }
            server.command(&target.database, doc! { "dropIndexes": &target.collection, "index": &name }).await?;
        }
        index.remove("v");
        index.remove("ns");
        // Building an index has no useful time limit.
        let command = doc! { "createIndexes": &target.collection, "indexes": [index] };
        server.client.database(&target.database).run_command(command).await?;
    }
    Ok(())
}

impl Transfers {
    pub fn new(
        supervisor: Arc<Supervisor>,
        expressions: Arc<Expressions>,
        audit: Arc<AuditService>,
        emit: Emit,
    ) -> Arc<Self> {
        Arc::new(Self { supervisor, expressions, audit, emit, files: Mutex::default(), jobs: Mutex::default() })
    }

    fn runtime(&self, connection_id: &str) -> Result<Arc<Runtime>> {
        self.supervisor.get(connection_id).map_err(|_| {
            let message = "Connect the selected connection before starting data transfer.";
            AppError::new(Category::ServerSelection, message)
        })
    }

    /// Remember files the user picked and describe them without their paths.
    pub async fn add_files(&self, connection_id: &str, paths: Vec<PathBuf>) -> Result<Value> {
        self.runtime(connection_id)?;
        let mut described = vec![];
        for path in paths {
            let (path, sheets) = blocking(move || table_file::sheet_names(&path).map(|sheets| (path, sheets))).await?;
            let token = new_id();
            described.push(json!({
                "token": token, "name": file_name(&path), "format": table_file::format_of(&path)?,
                "size": std::fs::metadata(&path).map_or(0, |info| info.len()), "sheets": sheets,
            }));
            let expires = Instant::now() + FILE_TOKEN_LIFETIME;
            self.files
                .lock()
                .unwrap()
                .insert(token, SelectedFile { path, connection_id: connection_id.into(), expires });
        }
        Ok(described.into())
    }

    fn file(&self, token: &str, connection_id: &str) -> Result<PathBuf> {
        let mut files = self.files.lock().unwrap();
        files.retain(|_, file| file.expires > Instant::now());
        let file = files
            .get_mut(token)
            .ok_or_else(|| AppError::not_found("Selected file token expired; choose the file again."))?;
        if file.connection_id != connection_id {
            return Err(AppError::validation("File token belongs to a different target connection."));
        }
        file.expires = Instant::now() + FILE_TOKEN_LIFETIME;
        Ok(file.path.clone())
    }

    pub async fn preview_file(
        &self,
        connection_id: &str,
        token: &str,
        sheet: Option<String>,
        delimiter: Option<String>,
    ) -> Result<Value> {
        let source = Source { path: self.file(token, connection_id)?, sheet: sheet.clone(), delimiter };
        let mut preview = blocking(move || table_file::preview(&source)).await?;
        preview["fileToken"] = token.into();
        if let Some(sheet) = sheet {
            preview["sheet"] = sheet.into();
        }
        Ok(preview)
    }

    pub async fn preview_collection(&self, connection_id: &str, source: &Namespace, filter: &str) -> Result<Value> {
        let runtime = self.runtime(connection_id)?;
        let filter = self.expressions.document(filter, "Transfer filter").await?;
        let documents: Vec<Document> = runtime
            .work(runtime.server.run(async {
                let collection = runtime.server.collection(source);
                let limit = PREVIEW_DOCUMENTS as i64 + 1;
                let mut cursor = collection.find(filter).limit(limit).max_time(PREVIEW_TIMEOUT).await?;
                let mut documents = vec![];
                while cursor.advance().await? {
                    documents.push(cursor.deserialize_current()?);
                }
                Ok(documents)
            }))
            .await?;
        let texts = documents.iter().take(PREVIEW_DOCUMENTS).map(|document| ejson::compact(&document.clone().into()));
        Ok(json!({ "documents": texts.collect::<Vec<_>>(), "truncated": documents.len() > PREVIEW_DOCUMENTS }))
    }

    pub async fn count_collection(&self, connection_id: &str, source: &Namespace, filter: &str) -> Result<Value> {
        let runtime = self.runtime(connection_id)?;
        runtime.work(crate::collection::count(&runtime.server, &self.expressions, source, filter, None)).await
    }

    pub fn start_import(
        self: &Arc<Self>,
        connection_id: &str,
        datasets: Vec<ImportDataset>,
        audit: AuditContext,
    ) -> Result<String> {
        let runtime = self.runtime(connection_id)?;
        let datasets: Vec<_> = datasets
            .into_iter()
            .map(|dataset| {
                let path = self.file(&dataset.file_token, connection_id)?;
                let source = Source { path, sheet: dataset.sheet.clone(), delimiter: dataset.delimiter.clone() };
                Ok((source, dataset))
            })
            .collect::<Result<_>>()?;
        let label = |(source, dataset): &(Source, ImportDataset)| {
            let sheet = source.sheet.as_ref().map(|sheet| format!(" / {sheet}")).unwrap_or_default();
            (format!("{}{sheet}", file_name(&source.path)), dataset.write.label())
        };
        let names = datasets.iter().map(label).collect();
        let connections = vec![(connection_id.to_owned(), runtime.clone())];
        self.start("file-import", connections, names, audit, Work::Import { target: runtime, datasets })
    }

    pub fn start_copy(
        self: &Arc<Self>,
        source_id: &str,
        target_id: &str,
        datasets: Vec<CopyDataset>,
        audit: AuditContext,
    ) -> Result<String> {
        let (source, target) = (self.runtime(source_id)?, self.runtime(target_id)?);
        for dataset in &datasets {
            if source_id == target_id && dataset.source() == dataset.write.target() {
                return Err(AppError::validation("Source and target namespace must be different."));
            }
        }
        let label = |dataset: &CopyDataset| {
            (format!("{}.{}", dataset.source_database, dataset.source_collection), dataset.write.label())
        };
        let names = datasets.iter().map(label).collect();
        let mut connections = vec![(source_id.to_owned(), source.clone())];
        if source_id != target_id {
            connections.push((target_id.to_owned(), target.clone()));
        }
        self.start("connection-copy", connections, names, audit, Work::Copy { source, target, datasets })
    }

    /// Lock the connections, open the audit entry and run the job.
    fn start(
        self: &Arc<Self>,
        kind: &'static str,
        connections: Vec<(String, Arc<Runtime>)>,
        names: Vec<(String, String)>,
        audit: AuditContext,
        work: Work,
    ) -> Result<String> {
        let id = new_id();
        let (connection_ids, runtimes): (Vec<_>, Vec<_>) = connections.into_iter().unzip();
        for (index, runtime) in runtimes.iter().enumerate() {
            if let Err(error) = runtime.lock_job(&id, JobKind::Transfer) {
                runtimes[..index].iter().for_each(|runtime| runtime.unlock_job(&id));
                return Err(error);
            }
        }
        self.audit.begin_job(&id, audit);
        let job = Arc::new(Job {
            id: id.clone(),
            kind,
            connection_ids,
            names,
            started_at: now_ms(),
            cancel: Cancel::default(),
            emit: self.emit.clone(),
            state: Mutex::default(),
        });
        self.jobs.lock().unwrap().insert(id.clone(), job.clone());
        tokio::spawn(self.clone().run(job, runtimes, work));
        Ok(id)
    }

    pub fn cancel(&self, job_id: &str) -> bool {
        let jobs = self.jobs.lock().unwrap();
        jobs.get(job_id).inspect(|job| job.cancel.cancel()).is_some()
    }

    async fn run(self: Arc<Self>, job: Arc<Job>, runtimes: Vec<Arc<Runtime>>, work: Work) {
        let result = match &work {
            Work::Import { target, datasets } => {
                job.event("preparing", "preflight", Some("Validating file mappings…"));
                target.work(self.import(&job, target, datasets)).await
            }
            Work::Copy { source, target, datasets } => {
                job.event("preparing", "preflight", Some("Validating source filters and target mappings…"));
                source.work(target.work(self.copy(&job, source, target, datasets))).await
            }
        };
        runtimes.iter().for_each(|runtime| runtime.unlock_job(&job.id));

        let copy = matches!(work, Work::Copy { .. });
        let mut update = FinishAudit { status: "success", ..Default::default() };
        match result {
            Ok(()) if copy => {
                job.event("completed", "finalizing", Some("Copy completed. Source data was not modified."));
            }
            Ok(()) => job.event("completed", "finalizing", Some("Import completed.")),
            Err(_) if job.cancel.is_cancelled() => {
                update.status = "cancelled";
                let message = if copy { "Copy cancelled. Source data was not modified." } else { "Import cancelled." };
                job.event("cancelled", "finalizing", Some(message));
            }
            Err(error) => {
                let error = error.redacted();
                update.status = "error";
                update.error_category = Some("DataTransfer".into());
                update.error_message = Some(error.message.clone());
                job.event("failed", "finalizing", Some(&error.message));
            }
        }
        {
            let state = job.state();
            update.result_count = Some(state.rows_read as i64);
            let written = state.datasets.iter().map(|counts| counts.inserted + counts.updated).sum::<usize>();
            update.affected_count = Some(written as i64);
        }
        self.audit.finish_job(&job.id, update);
    }

    async fn import(&self, job: &Job, runtime: &Runtime, datasets: &[(Source, ImportDataset)]) -> Result<()> {
        for (source, dataset) in datasets {
            job.cancel.check()?;
            job.state().datasets.push(Counts::default());
            let target = Target::open(&runtime.server, &dataset.write).await?;
            let mut rows = read_in_background(source.clone());
            let mut columns = vec![];
            let mut batch = Batch::default();
            while let Some(message) = job.cancel.or(async { Ok(rows.recv().await) }).await? {
                let row = match message? {
                    FileMessage::Headers(headers) => {
                        let position =
                            |mapping: &Mapping| headers.iter().position(|name| *name == mapping.source_column);
                        columns = dataset.mappings.iter().map(position).collect();
                        continue;
                    }
                    FileMessage::Row(row) => row,
                };
                let read = {
                    let mut state = job.state();
                    state.rows_read += 1;
                    state.rows_read
                };
                let policy = &dataset.empty_cell_policy;
                match map_row(&self.expressions, &row, &dataset.mappings, &columns, policy).await {
                    Ok(document) => {
                        let bytes = bson::to_vec(&document).map_or(0, |bytes| bytes.len());
                        if !batch.has_room(bytes) {
                            job.write(&target, &mut batch).await?;
                        }
                        batch.push(document, row.number.to_string(), bytes);
                    }
                    Err(error) => {
                        let stops = dataset.write.row_error_policy == "stop";
                        job.row_error(row.number.to_string(), &error, !stops);
                        if stops {
                            return Err(error);
                        }
                    }
                }
                if read % 100 == 0 {
                    job.event("running", "reading", None);
                }
            }
            job.write(&target, &mut batch).await?;
        }
        Ok(())
    }

    async fn copy(&self, job: &Job, source: &Runtime, target: &Runtime, datasets: &[CopyDataset]) -> Result<()> {
        let mut filters = vec![];
        for dataset in datasets {
            filters.push(self.expressions.document(&dataset.filter_source, "Transfer filter").await?);
        }
        for (dataset, filter) in datasets.iter().zip(filters) {
            job.cancel.check()?;
            job.state().datasets.push(Counts::default());
            let (from, to, metadata) = (dataset.source(), dataset.write.target(), &dataset.metadata);
            let mut indexes = vec![];
            if metadata.collection_options || metadata.validation_rules || metadata.indexes {
                let info = collection_info(&source.server, &from).await?.ok_or_else(|| {
                    let name = format!("{}.{}", from.database, from.collection);
                    AppError::not_found(format!("Source collection no longer exists: {name}"))
                })?;
                if metadata.indexes {
                    indexes = read_indexes(&source.server, &from).await?.unwrap_or_default();
                }
                prepare_target(&target.server, &to, &info, metadata).await?;
            }
            let writer = Target::open(&target.server, &dataset.write).await?;
            let mut cursor = job.cancel.or(async { Ok(source.server.collection(&from).find(filter).await?) }).await?;
            let mut batch = Batch::default();
            while job.cancel.or(async { Ok(cursor.advance().await?) }).await? {
                let bytes = cursor.current().as_bytes().len();
                let document = cursor.deserialize_current()?;
                if !batch.has_room(bytes) {
                    job.write(&writer, &mut batch).await?;
                }
                job.state().rows_read += 1;
                let id = document.get("_id").map(ejson::compact).unwrap_or_default();
                batch.push(document, id, bytes);
            }
            job.write(&writer, &mut batch).await?;
            if metadata.indexes {
                job.event("running", "metadata", Some("Creating target indexes…"));
                copy_indexes(&target.server, &to, indexes, metadata.recreate_conflicting_indexes).await?;
            }
        }
        Ok(())
    }

    /// The rows a job could not write, as CSV with a byte order mark for Excel.
    pub fn error_report(&self, job_id: &str) -> Result<String> {
        let job = self.jobs.lock().unwrap().get(job_id).cloned();
        let job = job.ok_or_else(|| AppError::not_found("Data transfer job report is no longer available."))?;
        let mut csv = String::from("\u{feff}dataset,target,source,row,category,message\r\n");
        for entry in &job.state().report {
            let (dataset, target) = job.names[entry.dataset].clone();
            let (source, row) = match job.kind {
                "file-import" => (String::new(), entry.source.clone()),
                _ => (entry.source.clone(), String::new()),
            };
            let cells = [dataset, target, source, row, entry.category.clone(), entry.message.clone()];
            csv += &(cells.map(csv_cell).join(",") + "\r\n");
        }
        Ok(csv)
    }
}

enum Work {
    Import { target: Arc<Runtime>, datasets: Vec<(Source, ImportDataset)> },
    Copy { source: Arc<Runtime>, target: Arc<Runtime>, datasets: Vec<CopyDataset> },
}

enum FileMessage {
    Headers(Vec<String>),
    Row(Row),
}

/// Files are read on a thread of their own, only as fast as rows are written.
/// It stops once the receiver is gone.
fn read_in_background(source: Source) -> mpsc::Receiver<Result<FileMessage>> {
    let (sender, receiver) = mpsc::channel(MAX_BATCH_DOCUMENTS);
    tokio::task::spawn_blocking(move || {
        let mut headers = |names: &[String]| {
            let _ = sender.blocking_send(Ok(FileMessage::Headers(names.to_vec())));
            Ok(())
        };
        let mut row = |row| Ok(sender.blocking_send(Ok(FileMessage::Row(row))).is_ok());
        if let Err(error) = table_file::read(&source, &mut headers, &mut row) {
            let _ = sender.blocking_send(Err(error));
        }
    });
    receiver
}

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    let stopped = |_| AppError::new(Category::Unknown, "Reading the file stopped unexpectedly.");
    tokio::task::spawn_blocking(work).await.map_err(stopped)?
}

fn file_name(path: &Path) -> String {
    path.file_name().unwrap_or_default().to_string_lossy().into_owned()
}

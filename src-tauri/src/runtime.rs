//! Everything that belongs to one open connection: the client, the script host,
//! retained pages, change streams and running work.
use std::collections::HashMap;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use mongodb::bson::{Bson, Document};
use mongodb::change_stream::ChangeStream;
use mongodb::options::FullDocumentType;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::{Mutex as AsyncMutex, Notify, watch};

use crate::ejson::{MAX_PREVIEW_BYTES, envelope};
use crate::error::{AppError, Category, Result};
use crate::expression::strict_value;
use crate::mongo::{Opened, open_client, server_version};
use crate::pages::{PageStore, parse_retained};
use crate::script::{DriverOps, HostConfig, ScriptHost};
use crate::util::{new_id, now_ms};

const CANCEL_GRACE: Duration = Duration::from_millis(750);
const STREAM_WAIT: Duration = Duration::from_secs(1);
const STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(600);

struct Stream {
    tab_id: String,
    events: Arc<AsyncMutex<ChangeStream<Document>>>,
    touched: Instant,
}

/// Called for every engine event with its run id, when it has one.
type EngineEvents = Arc<dyn Fn(Option<&str>, Value) + Send + Sync>;

/// Scripts in progress. Each one is guaranteed a final event, even when the
/// engine that runs it is stopped.
struct Executions {
    running: Mutex<HashMap<String, Execution>>,
    events: EngineEvents,
}

struct Execution {
    tab_id: Value,
    run_id: Value,
    started: Instant,
    /// The last `statement-started` event.
    statement: Value,
}

impl Executions {
    fn begin(&self, id: &str, request: &Value) {
        let execution = Execution {
            tab_id: request["tabId"].clone(),
            run_id: request["runId"].clone(),
            started: Instant::now(),
            statement: Value::Null,
        };
        self.running.lock().unwrap().insert(id.into(), execution);
    }

    /// Pass on an event of a script that has not finished yet.
    fn event(&self, id: &str, event: Value) {
        let mut running = self.running.lock().unwrap();
        let Some(execution) = running.get_mut(id) else { return };
        let mut payload = json!({ "executionId": id });
        for (key, value) in [("tabId", &execution.tab_id), ("runId", &execution.run_id)] {
            if !value.is_null() {
                payload[key] = value.clone();
            }
        }
        let run_id = execution.run_id.as_str().map(str::to_owned);
        if event["type"] == "statement-started" {
            execution.statement = event.clone();
        } else if event["type"] == "execution-finished" {
            running.remove(id);
        }
        drop(running);
        payload["event"] = event;
        (self.events)(run_id.as_deref(), payload);
    }

    /// End a script that can no longer report for itself.
    fn end(&self, id: &str, status: &str, error: Option<&AppError>) {
        let running =
            |execution: &Execution| (execution.started.elapsed().as_millis() as u64, execution.statement.clone());
        let Some((duration, statement)) = self.running.lock().unwrap().get(id).map(running) else { return };
        if let Some(error) = error {
            let range = if statement.is_null() {
                json!({ "startLine": 1, "startCol": 1, "endLine": 1, "endCol": 1 })
            } else {
                statement["range"].clone()
            };
            self.event(
                id,
                json!({
                    "type": "statement-error", "index": statement["index"].as_u64().unwrap_or(0),
                    "range": range, "error": error, "durationMs": duration,
                }),
            );
        }
        self.event(id, json!({ "type": "execution-finished", "status": status, "durationMs": duration }));
    }

    fn fail_all(&self, error: &AppError) {
        let ids: Vec<String> = self.running.lock().unwrap().keys().cloned().collect();
        ids.iter().for_each(|id| self.end(id, "failed", Some(error)));
    }
}

pub struct Runtime {
    pub server: Opened,
    pub version: String,
    pub connected_at: i64,
    pub pages: PageStore,
    id: String,
    last_used: AtomicI64,
    pending: AtomicUsize,
    executions: Arc<Executions>,
    streams: Mutex<HashMap<String, Stream>>,
    fetches: Mutex<HashMap<String, Arc<Notify>>>,
    job: Mutex<Option<(String, JobKind)>>,
    host: AsyncMutex<Option<Arc<ScriptHost>>>,
    closed: watch::Sender<bool>,
}

#[derive(Clone, Copy, PartialEq)]
pub enum JobKind {
    /// Reads only, so other work may go on.
    Export,
    /// Import or copy: no other write may run beside it.
    Transfer,
    /// As a transfer, and the connection must stay open until it has finished.
    Rename,
}

/// Counts a request while it runs.
struct InUse<'a>(&'a Runtime);

impl Drop for InUse<'_> {
    fn drop(&mut self) {
        self.0.pending.fetch_sub(1, Ordering::Relaxed);
        self.0.touch();
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamInput {
    pub database: String,
    pub collection: Option<String>,
    pub tab_id: String,
    pub pipeline_ejson: String,
    pub full_document: String,
}

impl Runtime {
    /// Connect and verify the server answers.
    pub async fn open(id: &str, uri: &str, overrides: &Document, events: EngineEvents) -> Result<Self> {
        let server = open_client(uri, overrides).await?;
        server.command("admin", mongodb::bson::doc! { "hello": 1 }).await?;
        let version = server.run(server_version(&server.client)).await.unwrap_or_else(|_| "unknown".into());
        Ok(Self {
            server,
            version,
            connected_at: now_ms(),
            pages: PageStore::default(),
            id: id.into(),
            last_used: AtomicI64::new(now_ms()),
            pending: AtomicUsize::new(0),
            executions: Arc::new(Executions { running: Mutex::default(), events }),
            streams: Mutex::default(),
            fetches: Mutex::default(),
            job: Mutex::default(),
            host: AsyncMutex::default(),
            closed: watch::channel(false).0,
        })
    }

    pub fn touch(&self) {
        self.last_used.store(now_ms(), Ordering::Relaxed);
    }

    /// Unused for `timeout_ms` with nothing running.
    pub fn is_idle(&self, timeout_ms: i64) -> bool {
        self.pending.load(Ordering::Relaxed) == 0
            && self.executions.running.lock().unwrap().is_empty()
            && self.streams.lock().unwrap().is_empty()
            && self.job.lock().unwrap().is_none()
            && now_ms() - self.last_used.load(Ordering::Relaxed) >= timeout_ms
    }

    /// Run work of this connection; closing the connection ends it.
    pub async fn work<T>(&self, operation: impl Future<Output = Result<T>>) -> Result<T> {
        self.pending.fetch_add(1, Ordering::Relaxed);
        let _in_use = InUse(self);
        let mut closed = self.closed.subscribe();
        tokio::select! {
            biased;
            _ = closed.wait_for(|closed| *closed) => {
                Err(AppError::new(Category::UtilityProcessCrash, "The connection was closed."))
            }
            result = operation => result,
        }
    }

    pub fn interrupt(&self) {
        self.closed.send_replace(true);
    }

    /// Release everything. Work in progress ends with an error.
    pub async fn close(&self) {
        self.interrupt();
        self.pages.clear();
        if let Some(host) = self.host.lock().await.take() {
            host.terminate();
        }
        self.streams.lock().unwrap().clear();
        self.server.client.clone().shutdown().immediate(true).await;
    }

    pub fn close_idle_handles(&self) {
        self.pages.close_idle();
        self.streams.lock().unwrap().retain(|_, stream| stream.touched.elapsed() < STREAM_IDLE_TIMEOUT);
    }

    // One large job may use the connection at a time.

    pub fn lock_job(&self, job_id: &str, kind: JobKind) -> Result<()> {
        let mut job = self.job.lock().unwrap();
        match (&*job, kind) {
            (None, _) => {}
            (Some((id, _)), _) if id == job_id => {}
            (Some((_, JobKind::Export)), JobKind::Export) => {
                return Err(AppError::validation("Another export is already running for this connection.")
                    .with_hint("Wait for it to finish or cancel it before starting another export."));
            }
            _ => return Err(AppError::validation("Another large data job is already using this connection.")),
        }
        *job = Some((job_id.into(), kind));
        Ok(())
    }

    pub fn unlock_job(&self, job_id: &str) {
        let mut job = self.job.lock().unwrap();
        if job.as_ref().is_some_and(|(id, _)| id == job_id) {
            *job = None;
        }
        self.touch();
    }

    pub fn assert_writable(&self) -> Result<()> {
        if self.job.lock().unwrap().as_ref().is_some_and(|(_, kind)| *kind != JobKind::Export) {
            return Err(AppError::validation(
                "A background data or database rename job is already using this connection.",
            ));
        }
        Ok(())
    }

    pub fn assert_not_renaming(&self) -> Result<()> {
        if self.job.lock().unwrap().as_ref().is_some_and(|(_, kind)| *kind == JobKind::Rename) {
            return Err(AppError::validation("A database rename is already using this connection."));
        }
        Ok(())
    }

    // Scripts

    async fn script_host(&self) -> Result<Arc<ScriptHost>> {
        let mut slot = self.host.lock().await;
        if let Some(host) = slot.as_ref().filter(|host| host.is_alive()) {
            return Ok(host.clone());
        }
        let ops = DriverOps::new(self.server.client.clone());
        let executions = self.executions.clone();
        let emit = move |mut envelope: Value| {
            let event = envelope["event"].take();
            executions.event(envelope["executionId"].as_str().unwrap_or_default(), event);
        };
        let host = ScriptHost::start(HostConfig {
            run_op: Box::new(move |name, payload| Box::pin(ops.clone().run(name, payload))),
            emit: Box::new(emit),
        })
        .await?;
        let info = json!({ "info": self.server.info().to_string(), "timeoutMS": self.server.timeout_ms });
        host.call("init", info).await?;
        let (stopped, executions) = (host.stopped(), self.executions.clone());
        tokio::spawn(async move { executions.fail_all(&stopped.await) });
        Ok(slot.insert(host).clone())
    }

    /// Start a script; its results arrive as engine events.
    pub async fn execute(&self, mut request: Value) -> Result<String> {
        let host = self.work(self.script_host()).await?;
        let id = new_id();
        request["connectionId"] = self.id.as_str().into();
        self.executions.begin(&id, &request);
        let (executions, args) = (self.executions.clone(), json!({ "request": request, "executionId": id }));
        // Not awaited: a script that never yields also keeps the engine from answering.
        let execution_id = id.clone();
        tokio::spawn(async move {
            if let Err(error) = host.call("execute", args).await {
                executions.end(&execution_id, "failed", Some(&error));
            }
        });
        Ok(id)
    }

    /// Stop a script. One that does not react in time takes the engine down with
    /// it; a new engine starts with the next script. Returns the outcome.
    pub async fn cancel_execution(&self, id: &str) -> &'static str {
        if !self.executions.running.lock().unwrap().contains_key(id) {
            return "not-found";
        }
        let Some(host) = self.running_host().await else { return "not-found" };
        let cancel = host.call("cancel", json!({ "executionId": id }));
        match tokio::time::timeout(CANCEL_GRACE, cancel).await {
            Ok(Ok(cancelled)) if cancelled == true => "cooperative",
            Ok(Ok(_)) => "not-found",
            _ => {
                self.executions.end(id, "cancelled", None);
                host.terminate();
                "runtime-restarted"
            }
        }
    }

    async fn running_host(&self) -> Option<Arc<ScriptHost>> {
        self.host.lock().await.clone().filter(|host| host.is_alive())
    }

    /// Call the script host about one of its cursors.
    async fn cursor_call(&self, method: &'static str, cursor_id: &str, args: Value) -> Result<Value> {
        match self.running_host().await {
            Some(host) => host.call(method, args).await,
            None => self.pages.namespace(cursor_id).map(Value::from),
        }
    }

    // Result pages: `pages` holds the Documents browser's, the script host those of scripts.

    pub async fn next_page(&self, cursor_id: &str, page_size: Option<u64>, operation_id: &str) -> Result<Value> {
        if self.pages.contains(cursor_id) {
            return Err(AppError::new(Category::CursorNotFound, "This result page is no longer pageable.")
                .with_hint("Request the next page again."));
        }
        let args = json!({
            "operationId": operation_id, "cursorId": cursor_id, "pageSize": page_size.unwrap_or(50),
        });
        self.cursor_call("cursorNext", cursor_id, args).await
    }

    pub async fn previous_page(&self, cursor_id: &str, operation_id: &str) -> Result<Value> {
        if self.pages.contains(cursor_id) {
            return Err(AppError::new(Category::CursorNotFound, "No previous page retained."));
        }
        let args = json!({ "operationId": operation_id, "cursorId": cursor_id });
        self.cursor_call("cursorPrevious", cursor_id, args).await
    }

    pub async fn full_value(&self, cursor_id: &str, full_value_id: &str) -> Result<Value> {
        if self.pages.contains(cursor_id) {
            return Ok(json!(self.pages.full_value(cursor_id, full_value_id)?));
        }
        let args = json!({ "cursorId": cursor_id, "fullValueId": full_value_id });
        self.cursor_call("cursorFull", cursor_id, args).await
    }

    pub async fn cursor_namespace(&self, cursor_id: &str) -> Result<String> {
        if self.pages.contains(cursor_id) {
            return self.pages.namespace(cursor_id);
        }
        let metadata = self.cursor_call("cursorMetadata", cursor_id, json!({ "cursorId": cursor_id })).await?;
        Ok(metadata["namespace"].as_str().unwrap_or_default().to_owned())
    }

    /// The current page of a result as complete documents.
    pub async fn cursor_documents(&self, cursor_id: &str) -> Result<Vec<Bson>> {
        if self.pages.contains(cursor_id) {
            return self.pages.documents(cursor_id);
        }
        let texts = self.cursor_call("cursorSnapshot", cursor_id, json!({ "cursorId": cursor_id })).await?;
        texts.as_array().into_iter().flatten().map(|text| parse_retained(text.as_str().unwrap_or_default())).collect()
    }

    pub async fn close_cursor(&self, cursor_id: &str) -> Result<()> {
        if !self.pages.close(cursor_id)
            && let Some(host) = self.running_host().await
        {
            host.call("cursorClose", json!({ "cursorId": cursor_id })).await?;
        }
        Ok(())
    }

    pub async fn close_tab(&self, tab_id: &str) -> Result<()> {
        self.pages.close_tab(tab_id);
        self.streams.lock().unwrap().retain(|_, stream| stream.tab_id != tab_id);
        if let Some(host) = self.running_host().await {
            host.call("ownerClose", json!({ "connectionId": self.id, "tabId": tab_id })).await?;
        }
        Ok(())
    }

    /// Run a read that `cancel_fetch` can end.
    pub async fn fetch<T>(&self, operation_id: &str, read: impl Future<Output = Result<T>>) -> Result<T> {
        let cancel = Arc::new(Notify::new());
        {
            let mut fetches = self.fetches.lock().unwrap();
            if fetches.contains_key(operation_id) {
                return Err(AppError::validation(format!("Fetch operation {operation_id} is already active.")));
            }
            fetches.insert(operation_id.into(), cancel.clone());
        }
        let result = tokio::select! {
            result = read => result,
            () = cancel.notified() => Err(AppError::cancelled("Fetch cancelled")),
        };
        self.fetches.lock().unwrap().remove(operation_id);
        result
    }

    pub async fn cancel_fetch(&self, operation_id: &str) -> Result<bool> {
        if let Some(cancel) = self.fetches.lock().unwrap().get(operation_id) {
            cancel.notify_one();
            return Ok(true);
        }
        match self.running_host().await {
            Some(host) => Ok(host.call("fetchCancel", json!({ "operationId": operation_id })).await? == true),
            None => Ok(false),
        }
    }

    // Change streams

    pub async fn start_stream(&self, input: &StreamInput) -> Result<Value> {
        let pipeline = pipeline(&input.pipeline_ejson)?;
        let full_document = match input.full_document.as_str() {
            "updateLookup" => Some(FullDocumentType::UpdateLookup),
            "whenAvailable" => Some(FullDocumentType::WhenAvailable),
            "required" => Some(FullDocumentType::Required),
            _ => None,
        };
        let database = self.server.client.database(&input.database);
        let collection = input.collection.as_ref().map(|name| database.collection::<Document>(name));
        let mut watch = match &collection {
            Some(collection) => collection.watch(),
            None => database.watch(),
        };
        watch = watch.pipeline(pipeline).max_await_time(STREAM_WAIT);
        if let Some(full_document) = full_document {
            watch = watch.full_document(full_document);
        }
        let events = self.server.run(watch).await?.with_type::<Document>();
        let id = new_id();
        let stream =
            Stream { tab_id: input.tab_id.clone(), events: Arc::new(AsyncMutex::new(events)), touched: Instant::now() };
        self.streams.lock().unwrap().insert(id.clone(), stream);
        Ok(json!({ "streamId": id }))
    }

    /// Up to `max_events` events, waiting about a second for the first one.
    pub async fn poll_stream(&self, id: &str, max_events: usize) -> Result<Value> {
        let stream = {
            let mut streams = self.streams.lock().unwrap();
            let stream = streams.get_mut(id).ok_or_else(|| {
                AppError::new(Category::CursorNotFound, format!("Change stream {id} is closed or expired."))
                    .with_hint("Start the change stream again.")
            })?;
            stream.touched = Instant::now();
            stream.events.clone()
        };
        let mut stream = stream.lock().await;
        let mut events = vec![];
        while events.len() < max_events && stream.is_alive() {
            let next = self.server.run(stream.next_if_any()).await.map_err(|error| AppError {
                message: format!("Change stream polling failed: {}", error.message),
                ..error
            })?;
            let Some(event) = next else { break };
            events.push(envelope(&event.into(), MAX_PREVIEW_BYTES));
        }
        let closed = !stream.is_alive();
        if closed {
            self.close_stream(id);
        }
        Ok(json!({ "events": events, "closed": closed }))
    }

    pub fn close_stream(&self, id: &str) {
        self.streams.lock().unwrap().remove(id);
        self.touch();
    }
}

fn pipeline(source: &str) -> Result<Vec<Document>> {
    const LABEL: &str = "Change stream pipeline";
    let invalid = || AppError::validation(format!("{LABEL} must be an array of objects."));
    let Bson::Array(stages) = strict_value(source, LABEL)? else { return Err(invalid()) };
    let stage = |stage| match stage {
        Bson::Document(stage) => Ok(stage),
        _ => Err(invalid()),
    };
    stages.into_iter().map(stage).collect()
}

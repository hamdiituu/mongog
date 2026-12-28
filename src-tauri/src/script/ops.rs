//! Driver operations behind `js/mongodb`: every payload and reply is one BSON
//! document. JavaScript builds the server commands; Rust owns connections,
//! cursors, sessions and change streams.
use std::collections::HashMap;
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::StreamExt;
use mongodb::action::Action;
use mongodb::bson::{self, Bson, Document, RawArrayBuf, RawDocumentBuf, doc};
use mongodb::change_stream::ChangeStream;
use mongodb::change_stream::event::ResumeToken;
use mongodb::change_stream::session::SessionChangeStream;
use mongodb::options::{ChangeStreamOptions, CursorType, SelectionCriteria, SessionOptions, TransactionOptions};
use mongodb::raw_batch_cursor::{RawBatch, RawBatchCursor, SessionRawBatchCursor};
use mongodb::{Client, ClientSession};
use serde::Deserialize;
use serde::de::DeserializeOwned;

use super::host::OpResult;
use crate::error::DriverError;
use crate::mongo::open_client;

type SharedSession = Arc<tokio::sync::Mutex<ClientSession>>;
type Shared<T> = Arc<tokio::sync::Mutex<T>>;

enum Cursor {
    Plain(Box<RawBatchCursor>),
    Session(Box<SessionRawBatchCursor>, SharedSession),
}

enum Stream {
    Plain(Box<ChangeStream<RawDocumentBuf>>),
    Session(Box<SessionChangeStream<RawDocumentBuf>>, SharedSession),
}

pub struct DriverOps {
    next_id: AtomicI32,
    clients: Mutex<HashMap<i64, Client>>,
    cursors: Mutex<HashMap<i64, Shared<Cursor>>>,
    sessions: Mutex<HashMap<i64, SharedSession>>,
    streams: Mutex<HashMap<i64, Shared<Stream>>>,
}

enum OpError {
    Mongo(mongodb::error::Error),
    Driver(DriverError),
}

impl<E: Into<mongodb::error::Error>> From<E> for OpError {
    fn from(error: E) -> Self {
        Self::Mongo(error.into())
    }
}

impl OpError {
    fn invalid(message: impl Into<String>) -> Self {
        Self::Driver(DriverError {
            name: "MongoInvalidArgumentError",
            message: message.into(),
            code: None,
            code_name: None,
            error_labels: Vec::new(),
        })
    }

    /// The JSON object `hostError` in `js/mongodb/errors.ts` reads.
    fn to_json(&self) -> String {
        let (error, response) = match self {
            Self::Driver(error) => (error.clone(), None),
            Self::Mongo(error) => {
                let response = error.server_response().and_then(|raw| Document::try_from(raw.clone()).ok());
                (DriverError::from(error), response)
            }
        };
        let mut json = serde_json::to_value(error).unwrap_or_default();
        if let Some(response) = response {
            json["response"] = Bson::Document(response).into_relaxed_extjson().to_string().into();
        }
        json.to_string()
    }
}

type Reply = Result<RawDocumentBuf, OpError>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommandRequest {
    client: i64,
    db: String,
    command: RawDocumentBuf,
    session: Option<i64>,
    read_preference: Option<SelectionCriteria>,
    #[serde(rename = "timeoutMS")]
    timeout_ms: Option<f64>,
    batch_size: Option<f64>,
    #[serde(default)]
    tailable: bool,
    #[serde(default)]
    await_data: bool,
    #[serde(rename = "getMoreMaxTimeMS")]
    get_more_max_time_ms: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HandleRequest {
    #[serde(alias = "cursor", alias = "stream")]
    client: i64,
    #[serde(rename = "timeoutMS")]
    timeout_ms: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionRequest {
    client: i64,
    session: i64,
    causal_consistency: bool,
    snapshot: bool,
}

#[derive(Deserialize)]
struct TransactionRequest {
    session: i64,
    options: Option<TransactionOptions>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StreamRequest {
    client: i64,
    db: String,
    scope: String,
    collection: Option<String>,
    pipeline: Vec<Document>,
    options: Document,
    session: Option<i64>,
    read_preference: Option<SelectionCriteria>,
}

#[derive(Deserialize)]
struct OpenRequest {
    client: i64,
    uri: String,
    options: Document,
}

fn parse<T: DeserializeOwned>(payload: &[u8]) -> Result<T, OpError> {
    bson::from_slice(payload).map_err(|error| OpError::invalid(error.to_string()))
}

async fn within<T>(limit: Option<f64>, work: impl Future<Output = Result<T, OpError>>) -> Result<T, OpError> {
    let Some(ms) = limit.filter(|ms| *ms > 0.0) else { return work.await };
    match tokio::time::timeout(Duration::from_secs_f64(ms / 1000.0), work).await {
        Ok(result) => result,
        Err(_) => Err(OpError::Driver(DriverError::timeout(ms as u64))),
    }
}

fn empty() -> Reply {
    Ok(RawDocumentBuf::new())
}

fn to_raw(document: Document) -> Reply {
    Ok(RawDocumentBuf::try_from(&document)?)
}

impl DriverOps {
    /// `connection` is the client behind the editor, addressed as client 0.
    pub fn new(connection: Client) -> Arc<Self> {
        Arc::new(Self {
            next_id: AtomicI32::new(1),
            clients: Mutex::new(HashMap::from([(0, connection)])),
            cursors: Mutex::default(),
            sessions: Mutex::default(),
            streams: Mutex::default(),
        })
    }

    pub async fn run(self: Arc<Self>, name: String, payload: Vec<u8>) -> OpResult {
        let result = match name.as_str() {
            "command" => self.command(&payload).await,
            "cursorOpen" => self.cursor_open(&payload).await,
            "cursorNext" => self.cursor_next(&payload).await,
            "cursorClose" => parse::<HandleRequest>(&payload).and_then(|request| {
                self.cursors.lock().unwrap().remove(&request.client);
                empty()
            }),
            "sessionStart" => self.session_start(&payload).await,
            "transactionStart" => self.transaction_start(&payload).await,
            "transactionCommit" => self.transaction_end(&payload, true).await,
            "transactionAbort" => self.transaction_end(&payload, false).await,
            "sessionEnd" => parse::<TransactionRequest>(&payload).and_then(|request| {
                self.sessions.lock().unwrap().remove(&request.session);
                empty()
            }),
            "streamOpen" => self.stream_open(&payload).await,
            "streamNext" => self.stream_next(&payload).await,
            "streamClose" => parse::<HandleRequest>(&payload).and_then(|request| {
                self.streams.lock().unwrap().remove(&request.client);
                empty()
            }),
            "clientOpen" => self.client_open(&payload).await,
            "clientClose" => self.client_close(&payload).await,
            other => Err(OpError::invalid(format!("Unknown driver operation {other}"))),
        };
        result.map(RawDocumentBuf::into_bytes).map_err(|error| error.to_json())
    }

    fn client(&self, id: i64) -> Result<Client, OpError> {
        self.clients.lock().unwrap().get(&id).cloned().ok_or_else(|| {
            OpError::Driver(DriverError {
                name: "MongoNotConnectedError",
                message: "Client must be connected before running operations".into(),
                code: None,
                code_name: None,
                error_labels: Vec::new(),
            })
        })
    }

    fn session(&self, id: i64) -> Result<SharedSession, OpError> {
        let session = self.sessions.lock().unwrap().get(&id).cloned();
        session.ok_or_else(|| OpError::invalid("Use of expired sessions is not permitted"))
    }

    fn new_id(&self) -> i64 {
        self.next_id.fetch_add(1, Ordering::Relaxed).into()
    }

    async fn command(&self, payload: &[u8]) -> Reply {
        let request: CommandRequest = parse(payload)?;
        let database = self.client(request.client)?.database(&request.db);
        within(request.timeout_ms, async {
            let action = database
                .run_raw_command(request.command)
                .optional(request.read_preference, |action, value| action.selection_criteria(value));
            Ok(match request.session {
                None => action.as_raw().await?,
                Some(id) => action.session(&mut *self.session(id)?.lock().await).as_raw().await?,
            })
        })
        .await
    }

    // Cursors -----------------------------------------------------------------

    async fn cursor_open(&self, payload: &[u8]) -> Reply {
        let request: CommandRequest = parse(payload)?;
        let database = self.client(request.client)?.database(&request.db);
        within(request.timeout_ms, async {
            let cursor_type = match (request.tailable, request.await_data) {
                (false, _) => CursorType::NonTailable,
                (true, false) => CursorType::Tailable,
                (true, true) => CursorType::TailableAwait,
            };
            let action = database
                .run_raw_cursor_command(request.command)
                .cursor_type(cursor_type)
                .optional(request.batch_size, |action, size| action.batch_size(size.abs() as u32))
                .optional(request.get_more_max_time_ms, |action, ms| {
                    action.max_time(Duration::from_secs_f64(ms / 1000.0))
                })
                .optional(request.read_preference, |action, value| action.selection_criteria(value));
            let cursor = match request.session {
                None => Cursor::Plain(Box::new(action.batch().await?)),
                Some(id) => {
                    let session = self.session(id)?;
                    let cursor = action.session(&mut *session.lock().await).batch().await?;
                    Cursor::Session(Box::new(cursor), session)
                }
            };
            self.read_batch(self.new_id(), Arc::new(tokio::sync::Mutex::new(cursor))).await
        })
        .await
    }

    async fn cursor_next(&self, payload: &[u8]) -> Reply {
        let request: HandleRequest = parse(payload)?;
        let cursor = self.cursors.lock().unwrap().get(&request.client).cloned();
        let cursor = cursor.ok_or_else(|| OpError::invalid("Cursor is closed"))?;
        within(request.timeout_ms, self.read_batch(request.client, cursor)).await
    }

    /// Read one server batch, keeping the cursor only while the server has more.
    async fn read_batch(&self, id: i64, cursor: Shared<Cursor>) -> Reply {
        let batch = match &mut *cursor.lock().await {
            Cursor::Plain(cursor) => cursor.next().await,
            Cursor::Session(cursor, session) => cursor.stream(&mut *session.lock().await).next().await,
        };
        let batch: Option<RawBatch> = batch.transpose().inspect_err(|_| {
            self.cursors.lock().unwrap().remove(&id);
        })?;
        let server_id = match &batch {
            Some(batch) => batch.as_raw_document().get_document("cursor")?.get_i64("id").unwrap_or(0),
            None => 0,
        };
        let mut reply = RawDocumentBuf::new();
        reply.append("cursor", id as i32);
        reply.append("done", server_id == 0);
        reply.append("serverId", server_id);
        match &batch {
            Some(batch) => reply.append_ref("batch", batch.doc_slices()?),
            None => reply.append("batch", RawArrayBuf::new()),
        }
        let mut cursors = self.cursors.lock().unwrap();
        if server_id == 0 {
            cursors.remove(&id);
        } else {
            cursors.insert(id, cursor);
        }
        Ok(reply)
    }

    // Sessions ----------------------------------------------------------------

    async fn session_start(&self, payload: &[u8]) -> Reply {
        let request: SessionRequest = parse(payload)?;
        let options = SessionOptions::builder()
            .causal_consistency(request.causal_consistency)
            .snapshot(request.snapshot.then_some(true))
            .build();
        let session = self.client(request.client)?.start_session().with_options(options).await?;
        let id = session.id().clone();
        self.sessions.lock().unwrap().insert(request.session, Arc::new(tokio::sync::Mutex::new(session)));
        to_raw(doc! { "id": id })
    }

    async fn transaction_start(&self, payload: &[u8]) -> Reply {
        let request: TransactionRequest = parse(payload)?;
        let session = self.session(request.session)?;
        session.lock().await.start_transaction().with_options(request.options).await?;
        empty()
    }

    async fn transaction_end(&self, payload: &[u8], commit: bool) -> Reply {
        let request: TransactionRequest = parse(payload)?;
        let session = self.session(request.session)?;
        let mut session = session.lock().await;
        if commit {
            session.commit_transaction().await?;
        } else {
            session.abort_transaction().await?;
        }
        empty()
    }

    // Change streams ------------------------------------------------------------

    async fn stream_open(&self, payload: &[u8]) -> Reply {
        let mut request: StreamRequest = parse(payload)?;
        let await_ms = take_number(&mut request.options, "maxAwaitTimeMS");
        let batch_size = take_number(&mut request.options, "batchSize");
        let mut options: ChangeStreamOptions = bson::from_document(request.options)?;
        options.max_await_time = await_ms.map(|ms| Duration::from_secs_f64(ms / 1000.0));
        options.batch_size = batch_size.map(|size| size as u32);
        options.selection_criteria = request.read_preference;
        let client = self.client(request.client)?;
        let database = client.database(&request.db);
        let collection = database.collection::<Document>(request.collection.as_deref().unwrap_or_default());
        let action = match request.scope.as_str() {
            "client" => client.watch(),
            "database" => database.watch(),
            _ => collection.watch(),
        };
        let action = action.pipeline(request.pipeline).with_options(options);
        let stream = match request.session {
            None => Stream::Plain(Box::new(action.await?.with_type())),
            Some(id) => {
                let session = self.session(id)?;
                let stream = action.session(&mut *session.lock().await).await?.with_type();
                Stream::Session(Box::new(stream), session)
            }
        };
        let id = self.new_id();
        self.streams.lock().unwrap().insert(id, Arc::new(tokio::sync::Mutex::new(stream)));
        to_raw(doc! { "stream": id })
    }

    /// One poll: the event, if any arrived within the server's await time.
    async fn stream_next(&self, payload: &[u8]) -> Reply {
        let request: HandleRequest = parse(payload)?;
        let stream = self.streams.lock().unwrap().get(&request.client).cloned();
        let stream = stream.ok_or_else(|| OpError::invalid("ChangeStream is closed"))?;
        let mut stream = stream.lock().await;
        let (event, token, alive) = match &mut *stream {
            Stream::Plain(stream) => (stream.next_if_any().await?, stream.resume_token(), stream.is_alive()),
            Stream::Session(stream, session) => {
                (stream.next_if_any(&mut *session.lock().await).await?, stream.resume_token(), stream.is_alive())
            }
        };
        let mut reply = RawDocumentBuf::new();
        reply.append("alive", alive);
        if let Some(event) = event {
            reply.append("event", event);
        }
        if let Some(token) = token.as_ref().and_then(raw_token) {
            reply.append("resumeToken", token);
        }
        Ok(reply)
    }

    // Script-owned clients --------------------------------------------------------

    async fn client_open(&self, payload: &[u8]) -> Reply {
        let request: OpenRequest = parse(payload)?;
        let opened = open_client(&request.uri, &request.options).await?;
        opened.client.database("admin").run_command(doc! { "ping": 1 }).await?;
        let info = opened.info();
        self.clients.lock().unwrap().insert(request.client, opened.client);
        to_raw(info)
    }

    async fn client_close(&self, payload: &[u8]) -> Reply {
        let request: HandleRequest = parse(payload)?;
        let client = self.clients.lock().unwrap().remove(&request.client);
        if let Some(client) = client {
            client.shutdown().immediate(true).await;
        }
        empty()
    }
}

fn take_number(options: &mut Document, key: &str) -> Option<f64> {
    match options.remove(key)? {
        Bson::Int32(value) => Some(value.into()),
        Bson::Int64(value) => Some(value as f64),
        Bson::Double(value) => Some(value),
        _ => None,
    }
}

fn raw_token(token: &ResumeToken) -> Option<RawDocumentBuf> {
    bson::to_raw_document_buf(token).ok()
}

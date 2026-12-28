//! The requests of the interface: every channel of `src/shared/ipc`.
mod connections;
mod documents;
mod jobs;
mod local;
mod query;
pub mod schema;

use std::path::PathBuf;
use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::audit::{AuditContext, AuditService};
use crate::connections::Connections;
use crate::error::{AppError, Category, Result};
use crate::export::Exports;
use crate::expression::Expressions;
use crate::mongo::Namespace;
use crate::rename::Renames;
use crate::runtime::Runtime;
use crate::settings::normalize_settings;
use crate::storage::{Database, FinishAudit};
use crate::supervisor::{Emit, Supervisor};
use crate::transfer::Transfers;
use crate::update::{Source, Updates};
use crate::vault::SecretVault;

/// File dialogs of the desktop. An empty answer means the user cancelled.
pub trait Dialogs: Send + Sync {
    fn open(&self, options: OpenDialog) -> DialogAnswer<Vec<PathBuf>>;
    fn save(&self, options: SaveDialog) -> DialogAnswer<Option<PathBuf>>;
}

pub type DialogAnswer<T> = BoxFuture<'static, T>;

#[derive(Default)]
pub struct OpenDialog {
    pub title: Option<&'static str>,
    pub filters: Vec<(&'static str, &'static [&'static str])>,
    pub multiple: bool,
}

pub struct SaveDialog {
    pub title: Option<&'static str>,
    pub filename: String,
    pub filter: Option<(&'static str, &'static str)>,
}

pub struct Ipc {
    db: Arc<Database>,
    audit: Arc<AuditService>,
    supervisor: Arc<Supervisor>,
    connections: Connections,
    expressions: Arc<Expressions>,
    exports: Arc<Exports>,
    transfers: Arc<Transfers>,
    renames: Arc<Renames>,
    updates: Arc<Updates>,
    version: String,
    dialogs: Box<dyn Dialogs>,
    confirmations: query::Confirmations,
}

pub struct Config {
    pub db: Arc<Database>,
    pub vault: SecretVault,
    pub emit: Emit,
    pub dialogs: Box<dyn Dialogs>,
    pub update_source: Option<Source>,
    /// Closes the app and starts it again after an update.
    pub restart: Box<dyn Fn() + Send + Sync>,
    pub version: String,
}

/// A checked payload. Missing texts read as empty; the check allowed that.
struct Payload(Value);

impl Payload {
    fn text(&self, name: &str) -> &str {
        self.optional(name).unwrap_or_default()
    }

    fn optional(&self, name: &str) -> Option<&str> {
        self.0[name].as_str()
    }

    fn connection(&self) -> &str {
        self.text("connectionId")
    }

    fn namespace(&self) -> Namespace {
        Namespace { database: self.text("database").into(), collection: self.text("collection").into() }
    }

    fn parse<T: DeserializeOwned>(&self) -> Result<T> {
        serde_json::from_value(self.0.clone()).map_err(|error| AppError::new(Category::Unknown, error.to_string()))
    }
}

type Answer<'a> = BoxFuture<'a, Result<Value>>;
/// `None` if the request is not one of the handler's own.
type Handled<'a> = BoxFuture<'a, Option<Result<Value>>>;

/// The counts of a finished operation, for its audit entry.
fn results(count: usize) -> FinishAudit {
    FinishAudit { result_count: Some(count as i64), ..Default::default() }
}

fn affected(count: &Value) -> FinishAudit {
    FinishAudit { affected_count: Some(count.as_i64().unwrap_or(0)), ..Default::default() }
}

fn list_length(value: &Value) -> usize {
    value.as_array().map_or(0, Vec::len)
}

fn no_counts(_: &Value) -> FinishAudit {
    FinishAudit::default()
}

impl Ipc {
    /// Must run inside the async runtime.
    pub fn new(config: Config) -> Self {
        let Config { db, vault, emit, dialogs, update_source, restart, version } = config;
        let changed = emit.clone();
        let audit = Arc::new(AuditService::new(db.clone(), move |event| changed(AUDIT_EVENT, event)));
        let settings = normalize_settings(&db.app_settings());
        let idle_timeout_ms = settings["connection"]["idleTimeoutMS"].as_i64().unwrap_or(0);
        let supervisor = Supervisor::new(audit.clone(), emit.clone(), idle_timeout_ms);
        let expressions = Arc::new(Expressions::default());
        tokio::spawn(supervisor.clone().sweep_forever());
        tokio::spawn(prune_forever(audit.clone()));
        Self {
            connections: Connections::new(db.clone(), vault, supervisor.clone()),
            exports: Exports::new(expressions.clone(), audit.clone(), emit.clone()),
            transfers: Transfers::new(supervisor.clone(), expressions.clone(), audit.clone(), emit.clone()),
            renames: Renames::new(db.clone(), audit.clone(), emit.clone()),
            updates: Updates::new(update_source, &version, emit, restart),
            version,
            confirmations: query::Confirmations::default(),
            db,
            audit,
            supervisor,
            expressions,
            dialogs,
        }
    }

    pub async fn close(&self) {
        self.supervisor.close_all().await;
    }

    /// Answer a request with an `IpcResult`.
    pub async fn call(&self, channel: &str, mut payload: Value) -> Value {
        if payload.is_null() {
            payload = json!({});
        }
        let result = match schema::check(channel, &mut payload) {
            None => Err(AppError::new(Category::Unknown, format!("Unknown IPC channel: {channel}"))),
            Some(Err(problem)) => Err(AppError {
                cause_message: Some(problem),
                ..AppError::new(Category::Unknown, format!("Invalid IPC payload for {channel}"))
            }),
            Some(Ok(())) => self.answer(channel, &Payload(payload)).await,
        };
        match result {
            Ok(value) => json!({ "ok": true, "value": value }),
            Err(error) => json!({ "ok": false, "error": error.redacted() }),
        }
    }

    async fn answer(&self, channel: &str, payload: &Payload) -> Result<Value> {
        let name = channel.strip_prefix("mongog:").unwrap_or(channel);
        if let Some(name) = name.strip_prefix("conn:") {
            if let Some(answer) = self.connection_request(name, payload).await {
                return answer;
            }
            if let Some(answer) = self.query_request(name, payload).await {
                return answer;
            }
            return self.document_request(name, payload).await;
        }
        if name.starts_with("export:") || name.starts_with("data-transfer:") {
            return self.job_request(name, payload).await;
        }
        self.local_request(name, payload).await
    }

    fn settings(&self) -> Value {
        normalize_settings(&self.db.app_settings())
    }

    /// The time limit of queries from the settings; zero waits for the server.
    fn query_timeout_ms(&self) -> u64 {
        self.settings()["execution"]["defaultTimeoutMS"].as_u64().unwrap_or(0)
    }

    fn assert_writable_profile(&self, connection_id: &str) -> Result<()> {
        if self.connections.profile(connection_id)?.read_only {
            let message = "This connection is read-only; document changes are disabled.";
            return Err(AppError::new(Category::ReadOnlyProtection, message));
        }
        Ok(())
    }

    /// The connection for a change by the user.
    fn writable(&self, connection_id: &str) -> Result<Arc<Runtime>> {
        self.assert_writable_profile(connection_id)?;
        let runtime = self.supervisor.get(connection_id)?;
        runtime.assert_writable()?;
        Ok(runtime)
    }

    /// Run an operation on the payload's connection with an audit entry. Boxed
    /// here, so that the compiler can tell that the handlers' futures are `Send`.
    fn audited<'a, T: Serialize + Send + 'a>(
        &'a self,
        payload: &Payload,
        context: AuditContext,
        operation: impl Future<Output = Result<T>> + Send + 'a,
        summarize: impl FnOnce(&T) -> FinishAudit + Send + 'a,
    ) -> Answer<'a> {
        let context = located(payload, context);
        Box::pin(async move {
            let value = self.audit.run(context, operation, summarize).await?;
            serde_json::to_value(value).map_err(|error| AppError::new(Category::Unknown, error.to_string()))
        })
    }
}

/// The context with the connection and namespace the payload names.
fn located(payload: &Payload, context: AuditContext) -> AuditContext {
    let own = |name: &str| payload.optional(name).map(str::to_owned);
    AuditContext {
        connection_id: context.connection_id.or_else(|| own("connectionId")),
        database: context.database.or_else(|| own("database")),
        collection: context.collection.or_else(|| own("collection")),
        ..context
    }
}

const AUDIT_EVENT: &str = "mongog:event:audit-changed";

/// Remove entries past their retention every 15 minutes.
async fn prune_forever(audit: Arc<AuditService>) {
    loop {
        tokio::time::sleep(std::time::Duration::from_secs(15 * 60)).await;
        audit.prune_safely();
    }
}

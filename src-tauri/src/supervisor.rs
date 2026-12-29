//! Owns the open connections: at most one runtime per profile, a limited number
//! in total, closed again after an idle period.
use std::collections::HashMap;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use mongodb::bson::Document;
use serde_json::{Value, json};
use tokio::sync::{Mutex as AsyncMutex, watch};

use crate::audit::{AuditContext, AuditService};
use crate::error::{AppError, Category, Result};
use crate::runtime::Runtime;
use crate::storage::FinishAudit;
use crate::util::now_ms;

const MAX_RUNTIMES: usize = 10;
const HANDLE_SWEEP: Duration = Duration::from_secs(30);

/// Sends a named event to the interface.
pub type Emit = Arc<dyn Fn(&str, Value) + Send + Sync>;

pub const ENGINE_EVENT: &str = "mongog:event:engine";
pub const STATE_EVENT: &str = "mongog:event:connection-state";

#[derive(Default)]
struct Slot {
    runtime: Option<Arc<Runtime>>,
    starting: bool,
}

pub struct Supervisor {
    slots: Mutex<HashMap<String, Slot>>,
    /// Only opens queue. Closing invalidates every caller already waiting.
    cancellations: Mutex<HashMap<String, watch::Sender<()>>>,
    locks: Mutex<HashMap<String, Arc<AsyncMutex<()>>>>,
    idle_timeout_ms: AtomicI64,
    audit: Arc<AuditService>,
    emit: Emit,
}

impl Supervisor {
    pub fn new(audit: Arc<AuditService>, emit: Emit, idle_timeout_ms: i64) -> Arc<Self> {
        Arc::new(Self {
            slots: Mutex::default(),
            cancellations: Mutex::default(),
            locks: Mutex::default(),
            idle_timeout_ms: AtomicI64::new(idle_timeout_ms),
            audit,
            emit,
        })
    }

    /// Close idle connections and expired handles until the app ends.
    pub async fn sweep_forever(self: Arc<Self>) {
        loop {
            tokio::time::sleep(HANDLE_SWEEP).await;
            self.sweep().await;
        }
    }

    async fn sweep(&self) {
        let timeout_ms = self.idle_timeout_ms.load(Ordering::Relaxed);
        let open: Vec<_> = {
            let slots = self.slots.lock().unwrap();
            slots.iter().filter_map(|(id, slot)| Some((id.clone(), slot.runtime.clone()?))).collect()
        };
        for (id, runtime) in open {
            runtime.close_idle_handles();
            if timeout_ms > 0 && runtime.is_idle(timeout_ms) {
                let generation = self.cancellation(&id);
                if let Ok(next) = self.detach(&id, Some(generation)).await
                    && !next.has_changed().unwrap_or(true)
                    && !self.is_connected(&id)
                {
                    self.report_idle_disconnect(&id, timeout_ms);
                }
            }
        }
    }

    fn report_idle_disconnect(&self, id: &str, timeout_ms: i64) {
        let started_at = now_ms();
        let entry = self.audit.begin(&AuditContext {
            connection_id: Some(id.into()),
            category: "connection",
            action: "connection.idle-disconnect",
            origin: "system",
            operation_class: "connection",
            summary: "Disconnect idle MongoDB connection".into(),
            detail: Some(json!({ "idleTimeoutMS": timeout_ms })),
            ..Default::default()
        });
        self.audit.finish(entry.as_deref(), started_at, FinishAudit { status: "success", ..Default::default() });
        self.state(
            id,
            json!({
                "status": "disconnected", "reason": "idle", "since": now_ms(), "idleTimeoutMS": timeout_ms,
            }),
        );
    }

    fn state(&self, id: &str, mut state: Value) {
        state["connectionId"] = id.into();
        (self.emit)(STATE_EVENT, state);
    }

    fn lock(&self, id: &str) -> Arc<AsyncMutex<()>> {
        self.locks.lock().unwrap().entry(id.into()).or_default().clone()
    }

    pub fn cancellation(&self, id: &str) -> watch::Receiver<()> {
        self.cancellations.lock().unwrap().entry(id.into()).or_insert_with(|| watch::channel(()).0).subscribe()
    }

    pub async fn connect(
        &self,
        id: &str,
        uri: &str,
        overrides: &Document,
        mut cancelled: watch::Receiver<()>,
    ) -> Result<Arc<Runtime>> {
        let lock = self.lock(id);
        let _guard = lock.lock().await;
        let interrupted = || AppError::cancelled("Connection cancelled.");
        {
            let mut slots = self.slots.lock().unwrap();
            if cancelled.has_changed().unwrap_or(true) {
                return Err(interrupted());
            }
            if let Some(runtime) = slots.get(id).and_then(|s| s.runtime.clone()) {
                runtime.touch();
                return Ok(runtime);
            }
            if slots.values().filter(|slot| slot.runtime.is_some() || slot.starting).count() >= MAX_RUNTIMES {
                return Err(AppError::new(
                    Category::Unknown,
                    format!("Maximum active runtimes ({MAX_RUNTIMES}) reached. Disconnect a connection first."),
                ));
            }
            slots.entry(id.into()).or_default().starting = true;
            self.state(id, json!({ "status": "connecting" }));
        }

        let (audit, emit, connection_id) = (self.audit.clone(), self.emit.clone(), id.to_owned());
        let events = move |run_id: Option<&str>, mut payload: Value| {
            if let Some(run_id) = run_id {
                audit.engine_event(run_id, &payload["event"]);
            }
            payload["connectionId"] = connection_id.as_str().into();
            emit(ENGINE_EVENT, payload);
        };
        let opened = tokio::select! {
            biased;
            _ = cancelled.changed() => return Err(interrupted()),
            result = Runtime::open(id, uri, overrides, Arc::new(events)) => result,
        };
        let mut slots = self.slots.lock().unwrap();
        if cancelled.has_changed().unwrap_or(true) {
            return Err(interrupted());
        }
        match opened {
            Ok(runtime) => {
                let runtime = Arc::new(runtime);
                let slot = Slot { runtime: Some(runtime.clone()), starting: false };
                slots.insert(id.into(), slot);
                self.state(
                    id,
                    json!({
                        "status": "connected", "runtimePid": std::process::id(),
                        "serverVersion": runtime.version, "connectedAt": runtime.connected_at,
                    }),
                );
                Ok(runtime)
            }
            Err(error) => {
                slots.remove(id);
                let error = error.redacted();
                self.state(id, json!({ "status": "error", "error": error }));
                Err(error)
            }
        }
    }

    pub fn get(&self, id: &str) -> Result<Arc<Runtime>> {
        let runtime = self.slots.lock().unwrap().get(id).and_then(|slot| slot.runtime.clone());
        let runtime = runtime.ok_or_else(|| {
            AppError::new(Category::UtilityProcessCrash, "This connection is not open. Connect and try again.")
        })?;
        runtime.touch();
        Ok(runtime)
    }

    pub fn is_connected(&self, id: &str) -> bool {
        self.slots.lock().unwrap().get(id).is_some_and(|slot| slot.runtime.is_some())
    }

    pub async fn disconnect(&self, id: &str) {
        let _ = self.detach(id, None).await;
    }

    // A save-and-connect may replace the old runtime only if no disconnect
    // intervened during testing. Reserve the next generation before cleanup.
    pub async fn detach(&self, id: &str, expected: Option<watch::Receiver<()>>) -> Result<watch::Receiver<()>> {
        let (runtime, next) = {
            let mut slots = self.slots.lock().unwrap();
            if expected.is_some_and(|rx| rx.has_changed().unwrap_or(true)) {
                return Err(AppError::cancelled("Connection cancelled."));
            }
            self.cancellations.lock().unwrap().remove(id);
            let runtime = slots.remove(id).and_then(|slot| slot.runtime);
            if let Some(runtime) = &runtime {
                runtime.interrupt();
                self.audit.interrupt_connection(id, "The connection was closed before the operation completed.");
            }
            (runtime, self.cancellation(id))
        };
        if let Some(runtime) = runtime {
            // A stuck driver must not block the UI or the next explicit open.
            let mut cleanup = tokio::spawn(async move { runtime.close().await });
            if tokio::time::timeout(Duration::from_millis(750), &mut cleanup).await.is_err() {
                cleanup.abort();
            }
        }
        Ok(next)
    }

    pub fn set_idle_timeout_ms(&self, timeout_ms: i64) {
        self.idle_timeout_ms.store(timeout_ms, Ordering::Relaxed);
        for runtime in self.slots.lock().unwrap().values().filter_map(|slot| slot.runtime.as_ref()) {
            runtime.touch();
        }
    }

    pub async fn close_all(&self) {
        let ids: Vec<String> = self.slots.lock().unwrap().keys().cloned().collect();
        futures_util::future::join_all(ids.iter().map(|id| self.disconnect(id))).await;
    }
}

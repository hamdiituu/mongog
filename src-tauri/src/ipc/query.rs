//! Scripts, SQL and the result pages of both.
use std::collections::VecDeque;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::{Handled, Ipc, Payload, list_length, located, no_counts, results};
use crate::audit::AuditContext;
use crate::error::{AppError, Category, Result};
use crate::util::new_id;

const CONFIRMATION_LIFETIME: Duration = Duration::from_secs(60);
const MAX_CONFIRMATIONS: usize = 1000;

/// Ties the user's confirmation to one run of exactly the SQL text they saw.
#[derive(Default)]
pub(super) struct Confirmations(Mutex<VecDeque<Confirmation>>);

struct Confirmation {
    token: String,
    digest: [u8; 32],
    expires: Instant,
}

fn digest(payload: &Payload) -> [u8; 32] {
    let parts = [payload.connection(), payload.text("database"), payload.text("source")];
    Sha256::digest(parts.join("\0")).into()
}

impl Confirmations {
    fn issue(&self, payload: &Payload) -> String {
        let mut pending = self.0.lock().unwrap();
        pending.retain(|entry| entry.expires > Instant::now());
        if pending.len() >= MAX_CONFIRMATIONS {
            pending.pop_front();
        }
        let token = new_id();
        let expires = Instant::now() + CONFIRMATION_LIFETIME;
        pending.push_back(Confirmation { token: token.clone(), digest: digest(payload), expires });
        token
    }

    fn consume(&self, payload: &Payload) -> bool {
        let mut pending = self.0.lock().unwrap();
        let token = payload.optional("confirmationToken");
        let position = pending.iter().position(|entry| Some(entry.token.as_str()) == token);
        let entry = position.and_then(|position| pending.remove(position));
        entry.is_some_and(|entry| entry.expires > Instant::now() && entry.digest == digest(payload))
    }
}

fn cursor(action: &'static str, summary: &'static str) -> AuditContext {
    AuditContext::new("cursor", action, "background", summary)
}

fn page_size(page: &Value) -> crate::storage::FinishAudit {
    results(list_length(&page["documents"]))
}

impl Ipc {
    pub(super) fn query_request<'a>(&'a self, name: &'a str, payload: &'a Payload) -> Handled<'a> {
        Box::pin(async move {
            let cursor_id = payload.text("cursorId");
            let operation_id = payload.text("operationId");
            // Closing or cancelling on a closed connection has nothing left to do.
            let open = || self.supervisor.get(payload.connection()).ok();
            Some(match name {
                "execute" => self.execute_script(payload).await,
                "execute-sql" => self.execute_sql(payload).await,
                "cursor:fetch-next" => {
                    let next = async {
                        let runtime = self.supervisor.get(payload.connection())?;
                        let size = payload.0["pageSize"].as_u64();
                        runtime.work(runtime.next_page(cursor_id, size, operation_id)).await
                    };
                    self.audited(payload, cursor("cursor.next", "Fetch next cursor page"), next, page_size).await
                }
                "cursor:fetch-prev" => {
                    let previous = async {
                        let runtime = self.supervisor.get(payload.connection())?;
                        runtime.work(runtime.previous_page(cursor_id, operation_id)).await
                    };
                    let context = cursor("cursor.previous", "Fetch previous cursor page");
                    self.audited(payload, context, previous, page_size).await
                }
                "cursor:fetch-full" => {
                    let full = async {
                        let runtime = self.supervisor.get(payload.connection())?;
                        runtime.work(runtime.full_value(cursor_id, payload.text("fullValueId"))).await
                    };
                    self.audited(payload, cursor("cursor.full-value", "Fetch full cursor value"), full, no_counts).await
                }
                "cursor:close" => {
                    let context = AuditContext { origin: "system", ..cursor("cursor.close", "Close query cursor") };
                    let close = async {
                        match open() {
                            Some(runtime) => runtime.close_cursor(cursor_id).await.map(|()| Value::Null),
                            None => Ok(Value::Null),
                        }
                    };
                    self.audited(payload, context, close, no_counts).await
                }
                "fetch:cancel" => {
                    let context =
                        AuditContext { origin: "user", ..cursor("cursor.fetch-cancel", "Cancel cursor fetch") };
                    let cancel = async {
                        let cancelled = match open() {
                            Some(runtime) => runtime.cancel_fetch(operation_id).await?,
                            None => false,
                        };
                        Ok(json!({ "cancelled": cancelled }))
                    };
                    self.audited(payload, context, cancel, no_counts).await
                }
                "owner:close" => {
                    let context =
                        AuditContext { origin: "system", ..cursor("cursor.close-owner", "Close tab-owned cursors") };
                    let close = async {
                        match open() {
                            Some(runtime) => runtime.close_tab(payload.text("tabId")).await.map(|()| Value::Null),
                            None => Ok(Value::Null),
                        }
                    };
                    self.audited(payload, context, close, no_counts).await
                }
                "execution:cancel" => {
                    let execution_id = payload.text("executionId");
                    let context = AuditContext {
                        correlation_id: Some(execution_id.into()),
                        ..AuditContext::new("query", "query.cancel", "admin", "Cancel query execution")
                    };
                    let cancel = async {
                        let outcome = match open() {
                            Some(runtime) => runtime.cancel_execution(execution_id).await,
                            None => "not-found",
                        };
                        Ok(json!({ "cancelled": outcome != "not-found", "outcome": outcome }))
                    };
                    self.audited(payload, context, cancel, no_counts).await
                }
                _ => return None,
            })
        })
    }

    async fn execute_script(&self, payload: &Payload) -> Result<Value> {
        let read_only = self.connections.profile(payload.connection())?.read_only;
        let mode = payload.text("mode");
        let detail = json!({ "source": payload.text("source"), "mode": mode });
        let context =
            AuditContext::new("query", "query.execute", "read", format!("Execute {mode} query")).detail(detail);
        let mut request = payload.0.clone();
        request["readOnly"] = read_only.into();
        // Trusted scripts run for as long as they need.
        if request["timeoutMS"].is_null() && mode == "query" {
            request["timeoutMS"] = self.query_timeout_ms().into();
        }
        self.execute(payload, context, request).await.map(|id| json!({ "executionId": id }))
    }

    /// Start a script. Its audit entry ends with the script's last event.
    async fn execute(&self, payload: &Payload, context: AuditContext, mut request: Value) -> Result<String> {
        let run_id = payload.optional("runId").map_or_else(new_id, str::to_owned);
        request["runId"] = run_id.as_str().into();
        self.audit.begin_job(&run_id, located(payload, context));
        let started = async { self.supervisor.get(payload.connection())?.execute(request).await }.await;
        started.inspect_err(|error| self.audit.fail_job(&run_id, error))
    }

    async fn execute_sql(&self, payload: &Payload) -> Result<Value> {
        let read_only = self.connections.profile(payload.connection())?.read_only;
        self.supervisor.get(payload.connection())?;
        let database = payload.text("database");
        let mut sql = self.expressions.call("translateSql", json!({ "source": payload.text("source") })).await?;
        if let Some(target) = sql["database"].as_str().filter(|target| *target != database) {
            let message = format!("SQL targets database \"{target}\" but the active database is \"{database}\".");
            let hint = format!("Select \"{target}\" in the database picker or remove the database qualifier.");
            return Err(AppError::validation(message).with_hint(hint));
        }
        let writes = sql["isWrite"] == true;
        if read_only && writes {
            let message = "This connection is read-only; INSERT, UPDATE and DELETE are blocked.";
            return Err(AppError::new(Category::ReadOnlyProtection, message)
                .with_hint("Use a MongoDB user with the read role for authoritative server-side protection."));
        }
        let source = sql.as_object_mut().and_then(|sql| sql.shift_remove("jsSource")).unwrap_or_default();
        let confirm =
            writes && sql["fullCollectionTarget"] == true && self.settings()["execution"]["confirmDestructive"] == true;
        if confirm && !self.confirmations.consume(payload) {
            let token = self.confirmations.issue(payload);
            return Ok(json!({ "status": "confirmation-required", "confirmationToken": token, "preview": sql }));
        }

        let collection = sql["collection"].as_str().unwrap_or_default();
        let kind = sql["kind"].as_str().unwrap_or_default().to_uppercase();
        let summary = format!("Execute SQL {kind} on {database}.{collection}");
        let class = if writes { "write" } else { "read" };
        let context = AuditContext {
            collection: Some(collection.into()),
            ..AuditContext::new("query", "sql.execute", class, summary)
        };
        let context = context.detail(json!({
            "statement": sql["kind"], "execution": sql["execution"],
            "fullCollectionTarget": sql["fullCollectionTarget"],
        }));
        let mut request = json!({
            "database": database, "mode": "query", "source": source, "sourceOffset": { "line": 0, "column": 0 },
            "readOnly": read_only,
        });
        for name in ["tabId", "pageSize", "timeoutMS"] {
            if !payload.0[name].is_null() {
                request[name] = payload.0[name].clone();
            }
        }
        if request["timeoutMS"].is_null() {
            request["timeoutMS"] = self.query_timeout_ms().into();
        }
        let id = self.execute(payload, context, request).await?;
        Ok(json!({ "status": "started", "executionId": id }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_confirmation_counts_once_and_for_one_text() {
        let confirmations = Confirmations::default();
        let payload = |source: &str, token: &str| {
            Payload(json!({ "connectionId": "c", "database": "d", "source": source, "confirmationToken": token }))
        };
        let token = confirmations.issue(&payload("DELETE FROM a", ""));
        assert!(!confirmations.consume(&payload("DELETE FROM a", "other")));
        assert!(confirmations.consume(&payload("DELETE FROM a", &token)));
        assert!(!confirmations.consume(&payload("DELETE FROM a", &token)));
        let token = confirmations.issue(&payload("DELETE FROM a", ""));
        assert!(!confirmations.consume(&payload("DELETE FROM b", &token)));
    }
}

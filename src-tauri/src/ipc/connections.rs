//! Groups, profiles and connecting.
use serde_json::{Value, json};

use super::{Handled, Ipc, Payload};
use crate::audit::AuditContext;
use crate::connections::{DraftRequest, ProfileUpdate, SecretAction, test_connection};
use crate::error::{AppError, Result};
use crate::storage::FinishAudit;

fn context(action: &'static str, connection_id: Option<&str>, summary: impl Into<String>) -> AuditContext {
    let context = AuditContext::new("connection", action, "connection", summary);
    AuditContext { connection_id: connection_id.map(Into::into), ..context }
}

/// A failed test is an answer for the interface but an error in the audit log.
fn test_outcome(test: &Value) -> FinishAudit {
    if test["ok"] == true { super::results(1) } else { failure(&test["error"]) }
}

fn failure(error: &Value) -> FinishAudit {
    let text = |name: &str| error[name].as_str().map(str::to_owned);
    FinishAudit {
        status: "error",
        error_category: text("category"),
        error_message: text("message"),
        ..Default::default()
    }
}

impl Ipc {
    pub(super) fn connection_request<'a>(&'a self, name: &'a str, payload: &'a Payload) -> Handled<'a> {
        Box::pin(async move {
            let connections = &self.connections;
            let id = payload.text("id");
            let profile_id = payload.text("profileId");
            Some(match name {
                "list-groups" => self.db.groups().map(|groups| json!(groups)),
                "create-group" => connections.create_group(payload.text("name")).map(|group| json!(group)),
                "update-group" => {
                    let (collapsed, order) =
                        (payload.0["collapsed"] == true, payload.0["sortOrder"].as_i64().unwrap_or(0));
                    connections.update_group(id, payload.text("name"), collapsed, order).map(|()| Value::Null)
                }
                "delete-group" => self.db.remove_group(id).map(|()| Value::Null),
                "list-profiles" => self.db.profiles().map(|profiles| json!(profiles)),
                "get-profile" => self.db.profile(profile_id).map(|profile| json!(profile)),
                "create-profile" => {
                    payload.parse().and_then(|update| connections.create_profile(update)).map(|profile| json!(profile))
                }
                "update-profile" => payload
                    .parse::<ProfileUpdate>()
                    .and_then(|update| connections.update_profile(id, update))
                    .map(|profile| json!(profile)),
                "delete-profile" => {
                    let context =
                        context("connection.delete", Some(id), "Delete connection profile and close its runtime");
                    let delete = async {
                        self.assert_not_renaming(id)?;
                        connections.delete_profile(id).await
                    };
                    self.audit.run(context, delete, |()| FinishAudit::default()).await.map(|()| Value::Null)
                }
                "connect" => {
                    let context = context("connection.connect", Some(profile_id), "Connect to MongoDB");
                    let connect = connections.connect(profile_id);
                    self.audit.run(context, connect, |()| FinishAudit::default()).await.map(|()| Value::Null)
                }
                "disconnect" => {
                    let context = context("connection.disconnect", Some(profile_id), "Disconnect from MongoDB");
                    let disconnect = async {
                        self.assert_not_renaming(profile_id)?;
                        self.supervisor.disconnect(profile_id).await;
                        Ok(())
                    };
                    self.audit.run(context, disconnect, |()| FinishAudit::default()).await.map(|()| Value::Null)
                }
                "get-state" => Ok(connections.state(profile_id)),
                "list-connected" => connections.connected_ids().map(|ids| json!(ids)),
                "test" => self.test_uri(payload).await,
                "test-draft" => match payload.parse::<DraftRequest>() {
                    Ok(request) => {
                        let summary = format!("Test connection draft \"{}\"", request.draft.name);
                        let context = context("connection.test-draft", request.profile_id.as_deref(), summary);
                        self.audit
                            .run(context, async { Ok(connections.test_draft(&request).await) }, test_outcome)
                            .await
                    }
                    Err(error) => Err(error),
                },
                "save-and-connect" => match payload.parse() {
                    Ok(request) => self.save_and_connect(request).await,
                    Err(error) => Err(error),
                },
                _ => return None,
            })
        })
    }

    fn assert_not_renaming(&self, connection_id: &str) -> Result<()> {
        self.supervisor.get(connection_id).map_or(Ok(()), |runtime| runtime.assert_not_renaming())
    }

    async fn test_uri(&self, payload: &Payload) -> Result<Value> {
        let options = serde_json::from_value(payload.0["options"].clone()).unwrap_or_default();
        let test = async { Ok(test_connection(payload.text("uri"), &options).await) };
        self.audit.run(context("connection.test", None, "Test temporary MongoDB connection"), test, test_outcome).await
    }

    /// Test a draft, then store it, then connect. Each step has its own entry
    /// inside the one of the whole request.
    async fn save_and_connect(&self, request: DraftRequest) -> Result<Value> {
        let name = request.draft.name.clone();
        let profile_id = request.profile_id.clone();
        let outer =
            context("connection.save-connect", profile_id.as_deref(), format!("Test, save and connect \"{name}\""));
        let steps = async {
            let cancellation = profile_id.as_ref().map(|id| self.supervisor.cancellation(id));
            let summary = format!("Validate connection draft \"{name}\"");
            let testing = context("connection.save-connect.test", profile_id.as_deref(), summary);
            let test = async { Ok(self.connections.test_draft(&request).await) };
            let test = self.audit.run(testing, test, test_outcome).await?;
            let unsaved = |test: Value| json!({ "test": test, "saved": false, "connected": false });
            if test["ok"] != true {
                return Ok(unsaved(test));
            }
            if request.profile_id.is_none() && !matches!(request.secret_action, SecretAction::Replace { .. }) {
                let error = AppError::validation("A new connection must provide an explicit credential state.");
                return Ok(unsaved(json!({ "ok": false, "error": error })));
            }
            if cancellation.as_ref().is_some_and(|rx| rx.has_changed().unwrap_or(true)) {
                return Err(AppError::cancelled("Connection cancelled."));
            }
            let profile = self.connections.save_draft(request)?;
            // The old connection stays until the new settings are tested and stored.
            let generation = self.supervisor.detach(&profile.id, cancellation).await?;
            let summary = format!("Connect saved profile \"{}\"", profile.name);
            let connecting = context("connection.save-connect.connect", Some(&profile.id), summary);
            let connect = self.connections.connect_current(&profile.id, generation);
            let connected = self.audit.run(connecting, connect, |()| FinishAudit::default()).await;
            let mut result = json!({ "test": test, "saved": true, "connected": connected.is_ok(), "profile": profile });
            if let Err(error) = connected {
                result["connectionError"] = json!(error.redacted());
            }
            Ok(result)
        };
        let outcome = |result: &Value| match (&result["connected"], &result["connectionError"]) {
            (Value::Bool(true), _) => super::results(1),
            (_, Value::Null) => failure(&result["test"]["error"]),
            (_, error) => failure(error),
        };
        self.audit.run(outer, steps, outcome).await
    }
}

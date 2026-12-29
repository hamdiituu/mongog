//! What the app keeps on this computer: settings, workspace, saved items, audit log.
use serde_json::{Value, json};

use super::{Answer, Ipc, Payload};
use crate::error::{AppError, Category, Result};
use crate::redaction::value_contains_known_secret_material;

const DEFAULT_SIDEBAR_WIDTH: i64 = 260;
const SIDEBAR_WIDTHS: std::ops::RangeInclusive<i64> = 180..=520;

impl Ipc {
    pub(super) fn local_request<'a>(&'a self, name: &'a str, payload: &'a Payload) -> Answer<'a> {
        Box::pin(async move {
            let (db, input, id) = (&self.db, &payload.0, payload.text("id"));
            match name {
                "system:info" => Ok(self.system_info()),
                "workspace:save" => {
                    let state = &input["state"];
                    db.save_workspace(&json!({
                        "version": 1, "sidebarWidth": state["sidebarWidth"], "expandedNodeKeys": [],
                        "groups": state["groups"], "tabs": state["tabs"], "activeTabId": state["activeTabId"],
                    }))?;
                    Ok(Value::Null)
                }
                "workspace:load" => Ok(db.workspace()?.map_or(Value::Null, |state| {
                    let width = state["sidebarWidth"].as_i64().filter(|width| SIDEBAR_WIDTHS.contains(width));
                    json!({
                        "groups": state["groups"], "tabs": state["tabs"], "activeTabId": state["activeTabId"],
                        "sidebarWidth": width.unwrap_or(DEFAULT_SIDEBAR_WIDTH),
                    })
                })),
                "settings:save" => {
                    let settings = &input["settings"];
                    db.set_setting("app", &settings.to_string())?;
                    self.supervisor.set_idle_timeout_ms(settings["connection"]["idleTimeoutMS"].as_i64().unwrap_or(0));
                    self.audit.prune_safely();
                    Ok(Value::Null)
                }
                "settings:load" => Ok(self.settings()),
                "saved:list" => db.saved_library(),
                "saved:folder:create" => db.create_saved_folder(input),
                "saved:folder:update" => db.update_saved_folder(input),
                "saved:folder:delete" => db.delete_saved_folder(id),
                "saved:item:create" | "saved:item:update" => {
                    self.assert_can_be_saved(&input["payload"]).await?;
                    db.save_item(input)
                }
                "saved:item:delete" => db.delete_saved_item(id).map(|()| Value::Null),
                "audit:list" => {
                    let number = |name: &str| input[name].as_i64().unwrap_or(0);
                    db.list_audit(&input["filter"], number("limit"), number("offset"))
                }
                "audit:summary" => self.audit.summary(&input["filter"], payload.text("bucket")),
                "audit:delete" => self.audit.delete_entry(id).map(|count| json!({ "deleted": count })),
                // Without a filter, that is for the scope "all", everything goes.
                "audit:clear" => self.audit.clear(&input["filter"]).map(|count| json!({ "deleted": count })),
                "updates:check" => Ok(self.updates.check().await),
                "updates:install" => self.updates.install().await.map(|()| Value::Null),
                "updates:dismiss" => {
                    self.updates.dismiss();
                    Ok(Value::Null)
                }
                _ => Err(AppError::new(Category::Unknown, format!("No handler for IPC channel {name}"))),
            }
        })
    }

    fn system_info(&self) -> Value {
        let platform = match std::env::consts::OS {
            "macos" => "darwin",
            "windows" => "win32",
            other => other,
        };
        // The interface was made for Electron and expects its versions too.
        json!({
            "appVersion": self.version, "electron": "unknown", "chrome": "unknown", "node": "unknown",
            "platform": platform,
        })
    }

    async fn assert_can_be_saved(&self, payload: &Value) -> Result<()> {
        if value_contains_known_secret_material(payload) {
            return Err(AppError::validation(
                "Saved content contains credential material. Remove credentials before saving.",
            ));
        }
        let criteria = match payload["type"].as_str() {
            Some("documents") => &payload["criteria"],
            _ => &payload["template"]["documentsState"]["applied"],
        };
        for (name, label) in [("filter", "Filter"), ("sort", "Sort"), ("projection", "Projection")] {
            let Some(source) = criteria[name].as_str().filter(|text| name == "filter" || !text.trim().is_empty())
            else {
                continue;
            };
            if self.expressions.document(source, label).await.is_err() {
                let message = "Saved document criteria must contain valid data-only object expressions.";
                return Err(AppError::validation(message));
            }
        }
        Ok(())
    }
}

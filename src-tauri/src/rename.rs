//! Renaming a database: its collections move one by one, without a rollback.
use std::sync::Arc;

use serde_json::{Value, json};

use crate::audit::{AuditContext, AuditService, category_name};
use crate::database;
use crate::error::Result;
use crate::runtime::{JobKind, Runtime};
use crate::storage::{Database, FinishAudit};
use crate::supervisor::Emit;
use crate::util::{new_id, now_ms};

pub const PROGRESS_EVENT: &str = "mongog:event:database-rename-progress";

pub struct Renames {
    db: Arc<Database>,
    audit: Arc<AuditService>,
    emit: Emit,
}

struct Job {
    id: String,
    connection_id: String,
    source: String,
    target: String,
    collections: Vec<String>,
    moved: usize,
    emit: Emit,
}

impl Job {
    fn event(&self, status: &str, message: String, fields: Value) {
        let mut event = json!({
            "jobId": self.id, "connectionId": self.connection_id, "sourceDatabase": self.source,
            "targetDatabase": self.target, "status": status, "collectionCount": self.collections.len(),
            "movedCount": self.moved, "message": message,
        });
        if let (Some(event), Value::Object(fields)) = (event.as_object_mut(), fields) {
            event.extend(fields);
        }
        (self.emit)(PROGRESS_EVENT, event);
    }

    async fn run(&mut self, runtime: &Runtime) -> Result<()> {
        self.event("preparing", "Checking database compatibility and target availability…".into(), Value::Null);
        self.collections = database::preflight_rename(&runtime.server, &self.source, &self.target).await?;
        while let Some(collection) = self.collections.get(self.moved) {
            self.event("running", format!("Moving {collection}…"), json!({ "currentCollection": collection }));
            database::move_collection(&runtime.server, &self.source, &self.target, collection).await?;
            self.moved += 1;
        }
        Ok(())
    }
}

impl Renames {
    pub fn new(db: Arc<Database>, audit: Arc<AuditService>, emit: Emit) -> Arc<Self> {
        Arc::new(Self { db, audit, emit })
    }

    pub fn start(
        self: &Arc<Self>,
        runtime: Arc<Runtime>,
        connection_id: &str,
        source: &str,
        target: &str,
        audit: AuditContext,
    ) -> Result<String> {
        let id = new_id();
        runtime.assert_not_renaming()?;
        runtime.lock_job(&id, JobKind::Rename)?;
        self.audit.begin_job(&id, audit);
        let job = Job {
            id: id.clone(),
            connection_id: connection_id.into(),
            source: source.into(),
            target: target.into(),
            collections: vec![],
            moved: 0,
            emit: self.emit.clone(),
        };
        job.event("queued", "Database rename queued.".into(), Value::Null);
        tokio::spawn(self.clone().run(runtime, job));
        Ok(id)
    }

    async fn run(self: Arc<Self>, runtime: Arc<Runtime>, mut job: Job) {
        let result = runtime.work(job.run(&runtime)).await;
        let warning = result.is_ok().then(|| self.update_local_references(&job).err()).flatten();
        runtime.unlock_job(&job.id);

        let (moved, remaining) = job.collections.split_at(job.moved);
        let mut fields = json!({ "movedCollections": moved, "remainingCollections": remaining });
        let mut update =
            FinishAudit { status: "success", affected_count: Some(job.moved as i64), ..Default::default() };
        match result {
            Ok(()) => {
                if let Some(error) = warning {
                    let message = "MongoDB rename completed, but local MongoG references could not be persisted";
                    fields["warning"] = format!("{message}: {}", error.redacted().message).into();
                }
                job.event("completed", format!("Database renamed to {}.", job.target), fields);
            }
            Err(error) => {
                let error = error.redacted();
                let mut message = error.message.clone();
                if job.moved > 0 {
                    message += &format!(" {} collection(s) were moved; no rollback was attempted.", job.moved);
                }
                if let Some(collection) = remaining.first() {
                    fields["currentCollection"] = collection.as_str().into();
                }
                update.status = "error";
                update.error_category = Some(category_name(error.category));
                update.error_message = Some(message.clone());
                fields["error"] = json!(error);
                job.event("failed", message, fields);
            }
        }
        self.audit.finish_job(&job.id, update);
    }

    fn update_local_references(&self, job: &Job) -> Result<()> {
        self.db.rename_database_context(&job.connection_id, &job.source, &job.target)?;
        if let Some(mut profile) = self.db.profile(&job.connection_id)?
            && profile.default_database.as_deref() == Some(&job.source)
        {
            profile.default_database = Some(job.target.clone());
            profile.updated_at = now_ms();
            self.db.save_profile(&profile)?;
        }
        Ok(())
    }
}

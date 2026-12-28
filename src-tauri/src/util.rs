use std::time::{SystemTime, UNIX_EPOCH};

use tokio::sync::watch;

use crate::error::{AppError, Result};

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_millis() as i64)
}

pub fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// Longest prefix of at most `max` bytes that ends on a character boundary.
pub fn truncate_utf8(text: &str, max: usize) -> &str {
    &text[..text.floor_char_boundary(max)]
}

/// Lets the user stop a background job.
#[derive(Clone)]
pub struct Cancel(watch::Sender<bool>);

impl Default for Cancel {
    fn default() -> Self {
        Self(watch::channel(false).0)
    }
}

impl Cancel {
    pub fn cancel(&self) {
        self.0.send_replace(true);
    }

    pub fn is_cancelled(&self) -> bool {
        *self.0.borrow()
    }

    pub fn check(&self) -> Result<()> {
        if self.is_cancelled() { Err(cancelled()) } else { Ok(()) }
    }

    /// Run a read that ends at once when the job is cancelled.
    pub async fn or<T>(&self, operation: impl Future<Output = Result<T>>) -> Result<T> {
        let mut signal = self.0.subscribe();
        tokio::select! {
            biased;
            _ = signal.wait_for(|cancelled| *cancelled) => Err(cancelled()),
            result = operation => result,
        }
    }
}

fn cancelled() -> AppError {
    AppError::cancelled("The operation was cancelled.")
}

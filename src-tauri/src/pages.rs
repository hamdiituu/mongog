//! Serialized pages of the Documents browser. Each page is an independent
//! skip/limit query (ADR-0014), so nothing here holds a server cursor.
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use mongodb::bson::{Bson, Document};
use serde_json::{Value, json};

use crate::ejson::{self, Envelope};
use crate::error::{AppError, Category, Result};
use crate::util::new_id;

const MAX_PAGE_BYTES: usize = 8 * 1024 * 1024;
const MAX_FULL_VALUE_BYTES: usize = 64 * 1024 * 1024;
const IDLE_TIMEOUT: Duration = Duration::from_secs(600);

/// Collects documents until the page is full or its byte budget is spent.
#[derive(Default)]
pub struct PageBuilder {
    documents: Vec<Envelope>,
    bytes: usize,
    /// Complete text of oversized documents, oldest first.
    full_values: Vec<Envelope>,
    full_bytes: usize,
}

impl PageBuilder {
    /// Returns false when the document does not fit in this page any more.
    pub fn push(&mut self, document: Document) -> bool {
        let (mut preview, full) = ejson::envelope_with_full(&Bson::Document(document), ejson::MAX_PREVIEW_BYTES);
        let bytes = preview.ejson.len();
        if !self.documents.is_empty() && self.bytes + bytes > MAX_PAGE_BYTES {
            return false;
        }
        if let Some(mut full) = full.filter(|full| full.byte_size <= MAX_FULL_VALUE_BYTES) {
            while self.full_bytes + full.byte_size > MAX_FULL_VALUE_BYTES {
                self.full_bytes -= self.full_values.remove(0).byte_size;
            }
            self.full_bytes += full.byte_size;
            full.full_value_id = Some(new_id());
            preview.full_value_id = full.full_value_id.clone();
            self.full_values.push(full);
        }
        self.bytes += bytes;
        self.documents.push(preview);
        true
    }

    pub fn len(&self) -> usize {
        self.documents.len()
    }

    pub fn is_empty(&self) -> bool {
        self.documents.is_empty()
    }
}

struct Page {
    tab_id: String,
    namespace: String,
    content: PageBuilder,
    touched: Instant,
}

#[derive(Default)]
pub struct PageStore(Mutex<HashMap<String, Page>>);

impl PageStore {
    /// Keep a page and return its id with the reply for the interface.
    pub fn insert(&self, tab_id: &str, namespace: String, content: PageBuilder, has_more: bool) -> Value {
        let id = new_id();
        let reply = json!({
            "cursorId": id, "documents": content.documents, "hasMore": has_more, "retainedBytes": content.bytes,
        });
        let page = Page { tab_id: tab_id.into(), namespace, content, touched: Instant::now() };
        self.0.lock().unwrap().insert(id, page);
        reply
    }

    pub fn contains(&self, id: &str) -> bool {
        self.0.lock().unwrap().contains_key(id)
    }

    fn with<T>(&self, id: &str, read: impl FnOnce(&Page) -> Result<T>) -> Result<T> {
        let mut pages = self.0.lock().unwrap();
        let page = pages.get_mut(id).ok_or_else(|| expired(id))?;
        page.touched = Instant::now();
        read(page)
    }

    pub fn full_value(&self, id: &str, full_value_id: &str) -> Result<Envelope> {
        self.with(id, |page| {
            let value = find_full(page, Some(full_value_id)).cloned();
            value.map(|value| Envelope { full_value_id: None, ..value }).ok_or_else(|| {
                not_retained("The full document value is no longer retained.")
                    .with_hint("Re-run the query to fetch this document again.")
            })
        })
    }

    pub fn namespace(&self, id: &str) -> Result<String> {
        self.with(id, |page| Ok(page.namespace.clone()))
    }

    /// The page as complete documents. An export must fail rather than write a
    /// shortened preview.
    pub fn documents(&self, id: &str) -> Result<Vec<Bson>> {
        let texts: Vec<String> = self.with(id, |page| {
            page.content
                .documents
                .iter()
                .map(|envelope| {
                    let complete = if envelope.truncated {
                        find_full(page, envelope.full_value_id.as_deref()).ok_or_else(|| {
                            not_retained("A complete document is no longer retained for export.")
                                .with_hint("Refresh the page or use a narrower projection, then export again.")
                        })?
                    } else {
                        envelope
                    };
                    Ok(complete.ejson.clone())
                })
                .collect()
        })?;
        texts.iter().map(|text| parse_retained(text)).collect()
    }

    pub fn close(&self, id: &str) -> bool {
        self.0.lock().unwrap().remove(id).is_some()
    }

    pub fn close_tab(&self, tab_id: &str) {
        self.0.lock().unwrap().retain(|_, page| page.tab_id != tab_id);
    }

    pub fn clear(&self) {
        self.0.lock().unwrap().clear();
    }

    pub fn close_idle(&self) {
        self.0.lock().unwrap().retain(|_, page| page.touched.elapsed() < IDLE_TIMEOUT);
    }
}

/// Decode a value this app serialized earlier.
pub fn parse_retained(text: &str) -> Result<Bson> {
    ejson::parse(text).map_err(|_| AppError::validation("A retained document could not be decoded for export."))
}

fn find_full<'a>(page: &'a Page, full_value_id: Option<&str>) -> Option<&'a Envelope> {
    let id = full_value_id?;
    page.content.full_values.iter().find(|value| value.full_value_id.as_deref() == Some(id))
}

fn not_retained(message: impl Into<String>) -> AppError {
    AppError { name: Some("CursorNotFound".into()), ..AppError::new(Category::CursorNotFound, message) }
}

fn expired(id: &str) -> AppError {
    not_retained(format!("Cursor {id} is closed or expired."))
        .with_hint("The cursor may have expired after the idle timeout; re-run the query.")
}

#[cfg(test)]
mod tests {
    use mongodb::bson::doc;

    use super::*;

    #[test]
    fn large_documents_stay_available_in_full() {
        let (store, mut builder) = (PageStore::default(), PageBuilder::default());
        let large = doc! { "_id": 1, "text": "x".repeat(ejson::MAX_PREVIEW_BYTES) };
        assert!(builder.push(large.clone()) && builder.push(doc! { "_id": 2 }));
        let page = store.insert("tab", "db.items".into(), builder, false);
        let id = page["cursorId"].as_str().unwrap();
        assert_eq!(page["documents"][0]["truncated"], true);
        let full = store.full_value(id, page["documents"][0]["fullValueId"].as_str().unwrap()).unwrap();
        assert_eq!(ejson::parse(&full.ejson).unwrap(), large.clone().into());
        assert_eq!(store.documents(id).unwrap(), [large.into(), doc! { "_id": 2 }.into()]);
        store.close_tab("other");
        assert!(store.contains(id));
        store.close_tab("tab");
        assert_eq!(store.documents(id).unwrap_err().category, Category::CursorNotFound);
    }

    #[test]
    fn the_byte_budget_ends_a_page() {
        let mut builder = PageBuilder::default();
        let document = doc! { "text": "x".repeat(200 * 1024) };
        while builder.push(document.clone()) {}
        assert_eq!(builder.len(), 40);
    }
}

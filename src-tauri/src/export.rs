//! Export of query results and collections to Excel, CSV and text files.
//!
//! Columns are known only after every row was read, so rows go to a temporary
//! file first and the output is written from there.
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use futures_util::TryStreamExt;
use mongodb::bson::{self, Bson, Document, doc};
use rust_xlsxwriter::{Format, Workbook, Worksheet, XlsxError};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::admin::file_error;
use crate::audit::{AuditContext, AuditService};
use crate::ejson::{self, Mode};
use crate::error::{AppError, Category, Result};
use crate::expression::Expressions;
use crate::mongo::Namespace;
use crate::names::locale_order;
use crate::runtime::{JobKind, Runtime};
use crate::storage::FinishAudit;
use crate::supervisor::Emit;
use crate::util::{Cancel, new_id};

pub const PROGRESS_EVENT: &str = "mongog:event:export-progress";
const TEMP_PREFIX: &str = "mongog-export-";
const STALE_TEMP: Duration = Duration::from_secs(24 * 3600);
const PROGRESS_INTERVAL: Duration = Duration::from_millis(250);
const EXCEL_MAX_COLUMNS: usize = 16_384;
const EXCEL_ROWS_PER_SHEET: u32 = 1_048_575;
const EXCEL_MAX_CELL: usize = 32_767;
const EXCEL_TRUNCATED: &str = "… [truncated for Excel; use CSV/TXT for the full value]";

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FileFormat {
    Xlsx,
    Csv,
    Txt,
}

impl FileFormat {
    pub fn extension(self) -> &'static str {
        match self {
            Self::Xlsx => "xlsx",
            Self::Csv => "csv",
            Self::Txt => "txt",
        }
    }

    pub fn description(self) -> &'static str {
        match self {
            Self::Xlsx => "Excel Workbook",
            Self::Csv => "Comma-separated values",
            Self::Txt => "Tab-separated text",
        }
    }
}

pub enum Rows {
    /// The page of a result that is on screen.
    Page {
        cursor_id: String,
    },
    /// A result without a cursor, as one row.
    Value(Bson),
    Collection {
        namespace: Namespace,
        filter: String,
        sort: Option<String>,
        projection: Option<String>,
    },
}

pub struct Request {
    pub rows: Rows,
    pub format: FileFormat,
    pub mode: Mode,
    /// Columns in the order the table shows them.
    pub column_order: Vec<String>,
    pub destination: PathBuf,
}

pub struct Exports {
    expressions: Arc<Expressions>,
    audit: Arc<AuditService>,
    emit: Emit,
    running: Mutex<HashMap<String, Cancel>>,
}

struct Job {
    id: String,
    connection_id: String,
    filename: String,
    cancel: Cancel,
    warnings: usize,
    rows: usize,
    emit: Emit,
    reported: Instant,
}

impl Job {
    fn event(&self, status: &str, phase: &str, rows: usize, total: Option<usize>, message: Option<String>) {
        let mut event = json!({
            "jobId": self.id, "connectionId": self.connection_id, "status": status, "phase": phase,
            "processedRows": rows, "filename": self.filename, "warningCount": self.warnings,
        });
        if let Some(total) = total {
            event["totalRows"] = total.into();
        }
        if let Some(message) = message {
            event["message"] = message.into();
        }
        (self.emit)(PROGRESS_EVENT, event);
    }

    /// Report rows, but not more often than the interface can use.
    fn progress(&mut self, phase: &str, rows: usize, total: Option<usize>) {
        if self.reported.elapsed() >= PROGRESS_INTERVAL {
            self.reported = Instant::now();
            self.event("running", phase, rows, total, None);
        }
    }
}

impl Exports {
    pub fn new(expressions: Arc<Expressions>, audit: Arc<AuditService>, emit: Emit) -> Arc<Self> {
        std::thread::spawn(remove_stale_directories);
        Arc::new(Self { expressions, audit, emit, running: Mutex::default() })
    }

    /// Start an export and return its job id.
    pub fn start(
        self: &Arc<Self>,
        runtime: Arc<Runtime>,
        connection_id: &str,
        request: Request,
        audit: AuditContext,
    ) -> Result<String> {
        let id = new_id();
        runtime.lock_job(&id, JobKind::Export)?;
        self.audit.begin_job(&id, audit);
        let cancel = Cancel::default();
        self.running.lock().unwrap().insert(id.clone(), cancel.clone());
        let job = Job {
            id: id.clone(),
            connection_id: connection_id.into(),
            filename: request.destination.file_name().unwrap_or_default().to_string_lossy().into_owned(),
            cancel,
            warnings: 0,
            rows: 0,
            emit: self.emit.clone(),
            reported: Instant::now(),
        };
        tokio::spawn(self.clone().run(runtime, job, request));
        Ok(id)
    }

    pub fn cancel(&self, job_id: &str) -> bool {
        let running = self.running.lock().unwrap();
        running.get(job_id).inspect(|cancel| cancel.cancel()).is_some()
    }

    async fn run(self: Arc<Self>, runtime: Arc<Runtime>, mut job: Job, request: Request) {
        job.event("running", "preparing", 0, None, None);
        let partial = with_suffix(&request.destination, &format!(".part-{}", job.id));
        let directory = std::env::temp_dir().join(format!("{TEMP_PREFIX}{}", job.id));
        let result = runtime.work(self.export(&runtime, &mut job, &request, &partial, &directory)).await;
        let _ = std::fs::remove_file(&partial);
        let _ = std::fs::remove_dir_all(&directory);
        runtime.unlock_job(&job.id);
        self.running.lock().unwrap().remove(&job.id);

        let mut update = FinishAudit { status: "success", ..Default::default() };
        match result {
            Ok(()) => {
                let message =
                    (job.warnings > 0).then(|| format!("{} value(s) required an export warning.", job.warnings));
                job.event("completed", "finalizing", job.rows, Some(job.rows), message);
            }
            Err(error) if job.cancel.is_cancelled() || error.category == Category::Cancellation => {
                update.status = "cancelled";
                job.event("cancelled", "finalizing", job.rows, None, Some("Export cancelled.".into()));
            }
            Err(error) => {
                let message = error.redacted().message;
                update.status = "error";
                update.error_category = Some("Export".into());
                update.error_message = Some(message.clone());
                job.event("error", "finalizing", job.rows, None, Some(message));
            }
        }
        update.result_count = Some(job.rows as i64);
        self.audit.finish_job(&job.id, update);
    }

    async fn export(
        &self,
        runtime: &Runtime,
        job: &mut Job,
        request: &Request,
        partial: &Path,
        directory: &Path,
    ) -> Result<()> {
        std::fs::create_dir(directory).map_err(|error| file_error("written", &error))?;
        let path = directory.join("rows.bson");
        let mut spool = SpoolWriter::create(&path)?;
        self.read_rows(runtime, job, &request.rows, &mut spool).await?;
        job.warnings += spool.warnings;
        let spool = spool.finish(path, &request.column_order)?;
        job.event("running", "writing", 0, Some(spool.rows), None);

        // Writing is pure file work; the job moves to a blocking thread and back.
        let (format, mode, partial_path) = (request.format, request.mode, partial.to_owned());
        let (cancel, rows) = (job.cancel.clone(), spool.rows);
        let (sender, mut progress) = tokio::sync::mpsc::unbounded_channel();
        let writer = tokio::task::spawn_blocking(move || {
            let mut report = |rows: usize| -> Result<()> {
                let _ = sender.send(rows);
                cancel.check()
            };
            match format {
                FileFormat::Xlsx => write_xlsx(&spool, &partial_path, mode, &mut report),
                _ => write_delimited(&spool, &partial_path, format, mode, &mut report).map(|()| 0),
            }
        });
        while let Some(written) = progress.recv().await {
            job.progress("writing", written, Some(rows));
        }
        job.warnings +=
            writer.await.map_err(|_| AppError::new(Category::Unknown, "The export stopped unexpectedly."))??;
        job.cancel.check()?;
        job.event("running", "finalizing", rows, Some(rows), None);
        // Replaces an existing file in one step on every platform.
        std::fs::rename(partial, &request.destination).map_err(|error| file_error("written", &error))
    }

    async fn read_rows(&self, runtime: &Runtime, job: &mut Job, rows: &Rows, spool: &mut SpoolWriter) -> Result<()> {
        match rows {
            Rows::Value(value) => spool.push(value.clone())?,
            Rows::Page { cursor_id } => {
                for value in runtime.cursor_documents(cursor_id).await? {
                    spool.push(value)?;
                }
            }
            Rows::Collection { namespace, filter, sort, projection } => {
                let filter = self.expressions.document(filter, "Filter").await?;
                let sort = self.expressions.optional_document(sort.as_deref(), "Sort").await?;
                let projection = self.expressions.optional_document(projection.as_deref(), "Projection").await?;
                let collection = runtime.server.collection(namespace);
                let mut find = collection.find(filter).sort(sort.unwrap_or_default());
                if let Some(projection) = projection {
                    find = find.projection(projection);
                }
                let cancel = job.cancel.clone();
                let mut cursor = cancel.or(runtime.server.run(find)).await?;
                while let Some(document) = cancel.or(runtime.server.run(cursor.try_next())).await? {
                    spool.push(document.into())?;
                    job.rows = spool.rows;
                    job.progress("reading", spool.rows, None);
                }
            }
        }
        job.rows = spool.rows;
        job.cancel.check()
    }
}

/// A result envelope of the interface as the value to export.
pub fn envelope_value(envelope: &Value) -> Result<Bson> {
    let text = envelope["ejson"].as_str().unwrap_or_default();
    if envelope["truncated"] == true {
        let bytes = envelope["byteSize"].as_i64().unwrap_or_default();
        return Ok(doc! { "$preview": text, "$truncated": true, "$originalBytes": bytes }.into());
    }
    ejson::parse(text).map_err(|_| AppError::validation("The result could not be decoded for export."))
}

struct SpoolWriter {
    file: BufWriter<File>,
    columns: HashSet<String>,
    rows: usize,
    warnings: usize,
}

struct Spool {
    path: PathBuf,
    columns: Vec<String>,
    rows: usize,
}

impl SpoolWriter {
    fn create(path: &Path) -> Result<Self> {
        let file = File::create(path).map_err(|error| file_error("written", &error))?;
        Ok(Self { file: BufWriter::new(file), columns: HashSet::new(), rows: 0, warnings: 0 })
    }

    fn push(&mut self, value: Bson) -> Result<()> {
        let row = flatten_row(value);
        for (column, value) in &row {
            if !self.columns.contains(column) {
                self.columns.insert(column.clone());
            }
            if column.ends_with("$truncated") && *value == Bson::Boolean(true) {
                self.warnings += 1;
            }
        }
        let bytes = bson::to_vec(&row).map_err(|error| AppError::validation(error.to_string()))?;
        self.file.write_all(&bytes).map_err(|error| file_error("written", &error))?;
        self.rows += 1;
        Ok(())
    }

    fn finish(mut self, path: PathBuf, column_order: &[String]) -> Result<Spool> {
        self.file.flush().map_err(|error| file_error("written", &error))?;
        Ok(Spool { path, columns: order_columns(self.columns, column_order), rows: self.rows })
    }
}

impl Spool {
    fn read(&self) -> Result<impl Iterator<Item = Result<Document>>> {
        let file = File::open(&self.path).map_err(|error| file_error("read", &error))?;
        let mut reader = BufReader::new(file);
        Ok((0..self.rows)
            .map(move |_| Document::from_reader(&mut reader).map_err(|error| AppError::validation(error.to_string()))))
    }
}

/// One column per leaf field; nested names are joined with dots.
fn flatten_row(value: Bson) -> Document {
    let mut row = Document::new();
    match value {
        Bson::Document(document) if ejson::db_ref(&document).is_none() => flatten_into(&mut row, document, ""),
        other => _ = row.insert("$value", other),
    }
    row
}

fn flatten_into(row: &mut Document, document: Document, prefix: &str) {
    if document.is_empty() && !prefix.is_empty() {
        row.insert(prefix, document);
        return;
    }
    for (key, value) in document {
        let path = field_path(prefix, &key);
        match value {
            Bson::Document(nested) if ejson::db_ref(&nested).is_none() => flatten_into(row, nested, &path),
            other => _ = row.insert(path, other),
        }
    }
}

fn field_path(prefix: &str, key: &str) -> String {
    match (ejson::is_identifier(key), prefix.is_empty()) {
        (true, true) => key.into(),
        (true, false) => format!("{prefix}.{key}"),
        (false, _) => format!("{prefix}[{}]", ejson::quoted(key)),
    }
}

/// `_id` first, then the order on screen, then the rest by name.
fn order_columns(mut columns: HashSet<String>, preferred: &[String]) -> Vec<String> {
    let mut ordered = vec![];
    for column in std::iter::once("_id").chain(preferred.iter().map(String::as_str)) {
        ordered.extend(columns.take(column));
    }
    let mut rest: Vec<String> = columns.into_iter().collect();
    rest.sort_by(|left, right| locale_order(left, right));
    ordered.extend(rest);
    ordered
}

type Report<'a> = &'a mut dyn FnMut(usize) -> Result<()>;

fn write_delimited(spool: &Spool, path: &Path, format: FileFormat, mode: Mode, report: Report) -> Result<()> {
    let (delimiter, line_end) = if format == FileFormat::Csv { (",", "\r\n") } else { ("\t", "\n") };
    let encode = if format == FileFormat::Csv { csv_cell } else { tsv_cell };
    let mut file = BufWriter::new(File::create(path).map_err(|error| file_error("written", &error))?);
    let mut write_line = |cells: Vec<String>| {
        let line = cells.join(delimiter);
        write!(file, "{line}{line_end}").map_err(|error| file_error("written", &error))
    };
    // The byte order mark makes Excel read the file as UTF-8.
    let mut header: Vec<String> = spool.columns.iter().map(|column| encode(protect(column.clone()))).collect();
    if let Some(first) = header.first_mut() {
        first.insert(0, '\u{feff}');
    }
    write_line(header)?;
    for (index, row) in spool.read()?.enumerate() {
        let row = row?;
        write_line(spool.columns.iter().map(|column| encode(text_value(row.get(column), mode))).collect())?;
        report(index + 1)?;
    }
    file.flush().map_err(|error| file_error("written", &error))
}

/// Returns how many values were shortened to fit a cell.
fn write_xlsx(spool: &Spool, path: &Path, mode: Mode, report: Report) -> Result<usize> {
    if spool.columns.len() > EXCEL_MAX_COLUMNS {
        let columns = spool.columns.len();
        return Err(AppError::validation(format!(
            "Excel supports at most {EXCEL_MAX_COLUMNS} columns; this export has {columns}."
        ))
        .with_hint("Choose CSV or TXT to export every column."));
    }
    let mut workbook = Workbook::new();
    let formats =
        Formats { header: Format::new().set_bold(), date: Format::new().set_num_format("yyyy-mm-dd hh:mm:ss.000") };
    let (mut rows, mut index, mut warnings) = (spool.read()?.peekable(), 0, 0);
    let mut sheet_number = 0;
    while sheet_number == 0 || rows.peek().is_some() {
        sheet_number += 1;
        let sheet = workbook.add_worksheet_with_constant_memory().map_err(xlsx_error)?;
        let name = if sheet_number == 1 { "Data".into() } else { format!("Data {sheet_number}") };
        start_sheet(sheet, &name, &spool.columns, &formats).map_err(xlsx_error)?;
        for (line, row) in (1..=EXCEL_ROWS_PER_SHEET).zip(&mut rows) {
            let row = row?;
            for (column, name) in (0u16..).zip(&spool.columns) {
                if let Some(value) = row.get(name) {
                    warnings +=
                        usize::from(write_cell(sheet, line, column, value, mode, &formats).map_err(xlsx_error)?);
                }
            }
            index += 1;
            report(index)?;
        }
    }
    workbook.save(path).map_err(xlsx_error)?;
    Ok(warnings)
}

struct Formats {
    header: Format,
    date: Format,
}

fn start_sheet(sheet: &mut Worksheet, name: &str, columns: &[String], formats: &Formats) -> Result<(), XlsxError> {
    sheet.set_name(name)?.set_freeze_panes(1, 0)?;
    for (index, column) in (0u16..).zip(columns) {
        sheet.set_column_width(index, (column.chars().count() as f64 + 2.0).clamp(10.0, 42.0))?;
        sheet.write_string_with_format(0, index, fit_cell(protect(column.clone())).0, &formats.header)?;
    }
    if let Some(last) = columns.len().checked_sub(1) {
        sheet.autofilter(0, 0, 0, last as u16)?;
    }
    Ok(())
}

/// Returns true when the value had to be shortened.
fn write_cell(
    sheet: &mut Worksheet,
    row: u32,
    column: u16,
    value: &Bson,
    mode: Mode,
    formats: &Formats,
) -> Result<bool, XlsxError> {
    match value {
        Bson::Boolean(value) => _ = sheet.write_boolean(row, column, *value)?,
        Bson::Int32(value) => _ = sheet.write_number(row, column, *value)?,
        Bson::Double(value) if value.is_finite() => _ = sheet.write_number(row, column, *value)?,
        // Excel has no dates before 1900 and gets 1900-02 wrong.
        Bson::DateTime(date) if date.timestamp_millis() >= -2_203_891_200_000 => {
            let serial = date.timestamp_millis() as f64 / 86_400_000.0 + 25_569.0;
            sheet.write_number_with_format(row, column, serial, &formats.date)?;
        }
        other => {
            let (text, shortened) = fit_cell(text_value(Some(other), mode));
            sheet.write_string(row, column, text)?;
            return Ok(shortened);
        }
    }
    Ok(false)
}

fn fit_cell(text: String) -> (String, bool) {
    if text.encode_utf16().count() <= EXCEL_MAX_CELL {
        return (text, false);
    }
    let mut room = EXCEL_MAX_CELL - EXCEL_TRUNCATED.encode_utf16().count();
    let fits = |c: &char| {
        let next = room.checked_sub(c.len_utf16());
        room = next.unwrap_or(0);
        next.is_some()
    };
    let mut short: String = text.chars().take_while(fits).collect();
    short.push_str(EXCEL_TRUNCATED);
    (short, true)
}

fn xlsx_error(error: XlsxError) -> AppError {
    match error {
        XlsxError::IoError(error) => file_error("written", &error),
        other => AppError::new(Category::Serialization, format!("The Excel file could not be written: {other}")),
    }
}

fn text_value(value: Option<&Bson>, mode: Mode) -> String {
    match value {
        None => String::new(),
        Some(Bson::String(text)) => protect(text.clone()),
        // Numbers cannot be formulas, whatever their sign.
        Some(number @ (Bson::Int32(_) | Bson::Double(_))) => ejson::render(number, mode),
        Some(other) => protect(ejson::render(other, mode)),
    }
}

/// Keep spreadsheet programs from running text as a formula.
fn protect(text: String) -> String {
    if text.trim_start().starts_with(['=', '+', '-', '@']) { format!("'{text}") } else { text }
}

pub fn csv_cell(text: String) -> String {
    if text.contains(['"', ',', '\r', '\n']) { format!("\"{}\"", text.replace('"', "\"\"")) } else { text }
}

fn tsv_cell(text: String) -> String {
    text.replace('\\', "\\\\").replace('\t', "\\t").replace('\r', "\\r").replace('\n', "\\n")
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut path = path.as_os_str().to_owned();
    path.push(suffix);
    path.into()
}

/// Directories left behind by a crash.
fn remove_stale_directories() {
    let Ok(entries) = std::fs::read_dir(std::env::temp_dir()) else { return };
    for entry in entries.flatten() {
        let modified = entry.metadata().and_then(|metadata| metadata.modified());
        let is_old = |time: SystemTime| time.elapsed().is_ok_and(|age| age > STALE_TEMP);
        if entry.file_name().to_string_lossy().starts_with(TEMP_PREFIX) && modified.is_ok_and(is_old) {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

/// A portable default file name such as `shop_orders_2026-01-31_09-05-00.csv`.
pub fn default_filename(database: &str, name: &str, format: FileFormat) -> String {
    let part = |text: &str, fallback: &str| {
        Some(filename_part(text)).filter(|part| !part.is_empty()).unwrap_or(fallback.into())
    };
    let time = chrono::Local::now().format("%Y-%m-%d_%H-%M-%S");
    format!("{}_{}_{time}.{}", part(database, "database"), part(name, "query"), format.extension())
}

fn filename_part(text: &str) -> String {
    let mut out = String::new();
    for c in text.chars() {
        let replace = c.is_control() || c.is_whitespace() || "<>:\"/\\|?*".contains(c);
        match (replace, out.ends_with('_')) {
            (true, true) => {}
            (true, false) => out.push('_'),
            (false, _) => out.push(c),
        }
    }
    out.trim_end_matches(['.', '_']).trim_start_matches('.').chars().take(80).collect()
}

#[cfg(test)]
mod tests {
    use mongodb::bson::DateTime;

    use super::*;

    fn spool(directory: &Path, rows: Vec<Bson>) -> Spool {
        let path = directory.join("rows");
        let mut writer = SpoolWriter::create(&path).unwrap();
        rows.into_iter().for_each(|row| writer.push(row).unwrap());
        writer.finish(path, &["b".into()]).unwrap()
    }

    fn rows() -> Vec<Bson> {
        vec![
            doc! { "a": { "x y": 1, "deep": { "z": [1, "t"] } }, "b": "=1+1", "_id": 1 }.into(),
            doc! { "_id": 2, "b": -5, "c": "say \"hi\",\nok", "when": DateTime::from_millis(0), "n": null }.into(),
            doc! { "_id": 3, "b": "x".repeat(40_000), "e": {} }.into(),
        ]
    }

    #[test]
    fn delimited_files_escape_cells() {
        let directory = tempfile::tempdir().unwrap();
        let mut spooled = spool(directory.path(), rows()[..2].to_vec());
        assert_eq!(spooled.columns, ["_id", "b", "a.deep.z", "a[\"x y\"]", "c", "n", "when"]);
        let out = directory.path().join("out");
        write_delimited(&spooled, &out, FileFormat::Csv, Mode::Mongosh, &mut |_| Ok(())).unwrap();
        let expected = "\u{feff}_id,b,a.deep.z,\"a[\"\"x y\"\"]\",c,n,when\r\n\
            1,'=1+1,\"[1, \"\"t\"\"]\",1,,,\r\n\
            2,-5,,,\"say \"\"hi\"\",\nok\",null,\"ISODate(\"\"1970-01-01T00:00:00.000Z\"\")\"\r\n";
        assert_eq!(std::fs::read_to_string(&out).unwrap(), expected);
        spooled.columns = vec!["c".into()];
        write_delimited(&spooled, &out, FileFormat::Txt, Mode::Canonical, &mut |_| Ok(())).unwrap();
        assert_eq!(std::fs::read_to_string(&out).unwrap(), "\u{feff}c\n\nsay \"hi\",\\nok\n");
    }

    #[test]
    fn workbooks_keep_types_and_shorten_long_text() {
        use calamine::{Data, Reader, open_workbook_auto};
        let directory = tempfile::tempdir().unwrap();
        let out = directory.path().join("out.xlsx");
        let spooled = spool(directory.path(), rows());
        assert_eq!(write_xlsx(&spooled, &out, Mode::Mongosh, &mut |_| Ok(())).unwrap(), 1);
        let sheet = open_workbook_auto(&out).unwrap().worksheet_range("Data").unwrap();
        assert_eq!(sheet.get_value((1, 1)), Some(&Data::String("'=1+1".into())));
        assert_eq!(sheet.get_value((2, 1)), Some(&Data::Float(-5.0)));
        let long = sheet.get_value((3, 1)).unwrap().to_string();
        assert!(long.encode_utf16().count() == EXCEL_MAX_CELL && long.ends_with(EXCEL_TRUNCATED));
    }

    #[test]
    fn single_values_and_names() {
        assert_eq!(flatten_row(Bson::Int32(1)), doc! { "$value": 1 });
        let reference = Bson::from(doc! { "$ref": "users", "$id": 1 });
        assert_eq!(flatten_row(reference.clone()), doc! { "$value": reference });
        let preview = envelope_value(&json!({ "ejson": "{", "truncated": true, "byteSize": 9 })).unwrap();
        assert_eq!(preview.as_document().unwrap().get("$originalBytes"), Some(&Bson::Int64(9)));
        assert_eq!(filename_part(" ../a b<>c.. "), "_.._a_b_c");
        assert!(default_filename("", "items", FileFormat::Csv).starts_with("database_items_2"));
    }
}

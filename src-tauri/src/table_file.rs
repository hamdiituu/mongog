//! Reading CSV and Excel files for import, and turning their cells into BSON.
use std::collections::HashSet;
use std::fs::File;
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};

use calamine::{Data, DataRef, Reader, Xlsx, XlsxError, open_workbook};
use chrono::{DateTime, Local, NaiveDate, NaiveDateTime, NaiveTime, TimeZone, Utc};
use mongodb::bson::{Bson, Decimal128, Document, oid::ObjectId};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::admin::file_error;
use crate::ejson::{self, js_number};
use crate::error::{AppError, Result};
use crate::expression::Expressions;

const PREVIEW_ROWS: usize = 100;
const DELIMITERS: [u8; 4] = [b',', b';', b'\t', b'|'];

/// Where to read rows from. Paths stay in the backend.
#[derive(Debug, Clone)]
pub struct Source {
    pub path: PathBuf,
    pub sheet: Option<String>,
    pub delimiter: Option<String>,
}

/// Cells by column; an absent cell is null.
pub struct Row {
    pub number: usize,
    pub cells: Vec<Value>,
}

pub fn format_of(path: &Path) -> Result<&'static str> {
    match path.extension().map(|extension| extension.to_string_lossy().to_lowercase()).as_deref() {
        Some("csv") => Ok("csv"),
        Some("xlsx") => Ok("xlsx"),
        _ => Err(AppError::validation("Only .csv and .xlsx files are supported.")),
    }
}

pub fn sheet_names(path: &Path) -> Result<Vec<String>> {
    Ok(if format_of(path)? == "xlsx" { open_xlsx(path)?.sheet_names() } else { vec![] })
}

/// Read the file: `headers` gets the first row, `row` every other one until it
/// returns false.
pub fn read(
    source: &Source,
    headers: &mut dyn FnMut(&[String]) -> Result<()>,
    row: &mut dyn FnMut(Row) -> Result<bool>,
) -> Result<()> {
    if format_of(&source.path)? == "csv" { read_csv(source, headers, row) } else { read_xlsx(source, headers, row) }
}

fn open(path: &Path) -> Result<File> {
    File::open(path).map_err(|error| file_error("read", &error))
}

fn read_csv(
    source: &Source,
    headers: &mut dyn FnMut(&[String]) -> Result<()>,
    row: &mut dyn FnMut(Row) -> Result<bool>,
) -> Result<()> {
    let delimiter = match source.delimiter.as_deref().map(str::as_bytes) {
        Some([byte]) => *byte,
        Some(_) => return Err(AppError::validation("The delimiter must be a single plain character.")),
        None => detect_delimiter(&source.path)?,
    };
    let mut reader = csv::ReaderBuilder::new().delimiter(delimiter).has_headers(false).from_reader(open(&source.path)?);
    for (index, record) in reader.byte_records().enumerate() {
        let record = record.map_err(csv_error)?;
        let cells = record.iter().map(|cell| String::from_utf8_lossy(cell).into_owned());
        if index == 0 {
            headers(&checked_headers(cells.collect())?)?;
        } else if !row(Row { number: index + 1, cells: cells.map(Value::from).collect() })? {
            break;
        }
    }
    Ok(())
}

fn csv_error(error: csv::Error) -> AppError {
    match error.into_kind() {
        csv::ErrorKind::Io(error) => file_error("read", &error),
        csv::ErrorKind::UnequalLengths { pos, expected_len, len } => {
            let line = pos.map_or(0, |pos| pos.line());
            AppError::validation(format!("Invalid CSV row on line {line}: expected {expected_len} columns, got {len}."))
        }
        _ => AppError::validation("The CSV file could not be read."),
    }
}

/// The candidate that occurs most often in the first record, outside quotes.
fn detect_delimiter(path: &Path) -> Result<u8> {
    let mut sample = vec![];
    open(path)?.take(64 * 1024).read_to_end(&mut sample).map_err(|error| file_error("read", &error))?;
    let (mut quoted, mut counts) = (false, [0; 4]);
    for byte in sample {
        match byte {
            b'"' => quoted = !quoted,
            b'\n' | b'\r' if !quoted => break,
            _ if !quoted => {
                if let Some(index) = DELIMITERS.iter().position(|delimiter| *delimiter == byte) {
                    counts[index] += 1;
                }
            }
            _ => {}
        }
    }
    // `max_by_key` keeps the last of equal counts, so look from the end.
    let best = (0..DELIMITERS.len()).rev().max_by_key(|index| counts[*index]).unwrap_or(0);
    Ok(DELIMITERS[best])
}

type Workbook = Xlsx<BufReader<File>>;

fn open_xlsx(path: &Path) -> Result<Workbook> {
    open(path)?;
    open_workbook(path).map_err(xlsx_error)
}

fn xlsx_error(error: XlsxError) -> AppError {
    AppError::validation(format!("The Excel file could not be read: {error}"))
}

fn read_xlsx(
    source: &Source,
    headers: &mut dyn FnMut(&[String]) -> Result<()>,
    row: &mut dyn FnMut(Row) -> Result<bool>,
) -> Result<()> {
    let mut workbook = open_xlsx(&source.path)?;
    let names = workbook.sheet_names();
    let wanted = source.sheet.as_deref();
    let missing =
        || AppError::validation(format!("Excel sheet not found or empty: {}", wanted.unwrap_or("first sheet")));
    let sheet = names.into_iter().find(|name| wanted.is_none_or(|wanted| wanted == name)).ok_or_else(missing)?;
    // Formulas without a stored result read as empty cells; find them first.
    let formulas = workbook.worksheet_formula(&sheet).map_err(xlsx_error)?;

    let mut columns: Option<Vec<String>> = None;
    let mut finish = |index: u32, cells: Vec<Value>| -> Result<bool> {
        let Some(columns) = &columns else {
            let names = checked_headers(cells.iter().map(cell_text).collect())?;
            headers(&names)?;
            columns = Some(names);
            return Ok(true);
        };
        let number = index as usize + 1;
        for (column, name) in (0u32..).zip(columns) {
            let empty = cells.get(column as usize).is_none_or(Value::is_null);
            if empty && formulas.get_value((index, column)).is_some_and(|formula| !formula.is_empty()) {
                return Err(AppError::validation(format!(
                    "Formula at row {number}, column \"{name}\" has no cached result."
                )));
            }
        }
        row(Row { number, cells })
    };

    let mut cells = workbook.worksheet_cells_reader(&sheet).map_err(xlsx_error)?;
    let mut current: Option<(u32, Vec<Value>)> = None;
    while let Some(cell) = cells.next_cell().map_err(xlsx_error)? {
        let (index, column) = cell.get_position();
        if current.as_ref().is_some_and(|(row, _)| *row != index) {
            let (row, cells) = current.take().expect("checked above");
            if !finish(row, cells)? {
                return Ok(());
            }
        }
        let (_, values) = current.get_or_insert_with(|| (index, vec![]));
        values.resize(column as usize, Value::Null);
        values.push(cell_value(cell.get_value()));
    }
    let Some((row, cells)) = current else { return Err(missing()) };
    finish(row, cells).map(|_| ())
}

fn cell_value(cell: &DataRef) -> Value {
    match Data::from(cell.clone()) {
        Data::Empty => Value::Null,
        Data::String(text) | Data::DateTimeIso(text) | Data::DurationIso(text) => text.into(),
        Data::Int(value) => value.into(),
        Data::Float(value) => number(value),
        Data::Bool(value) => value.into(),
        Data::Error(error) => error.to_string().into(),
        Data::DateTime(date) if date.is_datetime() => {
            let (year, month, day, hour, minute, second, ms) = date.to_ymd_hms_milli();
            format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{ms:03}Z").into()
        }
        Data::DateTime(duration) => number(duration.as_f64()),
    }
}

fn number(value: f64) -> Value {
    if value.fract() == 0.0 && value.abs() < 9e15 { (value as i64).into() } else { json!(value) }
}

fn checked_headers(headers: Vec<String>) -> Result<Vec<String>> {
    let headers: Vec<String> = headers.iter().map(|header| header.trim().to_owned()).collect();
    if headers.iter().any(String::is_empty) {
        return Err(AppError::validation("Every source column must have a header."));
    }
    if headers.iter().map(|header| header.to_lowercase()).collect::<HashSet<_>>().len() != headers.len() {
        return Err(AppError::validation("Source column headers must be unique."));
    }
    Ok(headers)
}

/// The first rows with a suggested type for every column.
pub fn preview(source: &Source) -> Result<Value> {
    let (mut headers, mut rows) = (vec![], vec![]);
    read(
        source,
        &mut |names| {
            headers = names.to_vec();
            Ok(())
        },
        &mut |row| {
            rows.push(row.cells);
            Ok(rows.len() <= PREVIEW_ROWS)
        },
    )?;
    let truncated = rows.len() > PREVIEW_ROWS;
    rows.truncate(PREVIEW_ROWS);
    let column = |index: usize| rows.iter().map(move |row| row.get(index).unwrap_or(&Value::Null));
    let mappings = headers.iter().enumerate().map(|(index, header)| {
        json!({
            "sourceColumn": header, "included": true, "targetField": header, "type": infer_type(header, column(index)),
        })
    });
    let mut preview = json!({ "suggestedMappings": mappings.collect::<Vec<_>>(), "truncated": truncated });
    let named = |row: &Vec<Value>| -> Value {
        let cells = headers.iter().enumerate();
        cells.map(|(index, header)| (header.clone(), row.get(index).cloned().unwrap_or(Value::Null))).collect()
    };
    preview["rows"] = rows.iter().map(named).collect();
    preview["headers"] = json!(headers);
    if format_of(&source.path)? == "csv" {
        preview["delimiter"] = match &source.delimiter {
            Some(delimiter) => delimiter.as_str().into(),
            None => char::from(detect_delimiter(&source.path)?).to_string().into(),
        };
    }
    Ok(preview)
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ColumnType {
    String,
    Boolean,
    Int32,
    Long,
    Double,
    Decimal128,
    Date,
    ObjectId,
    #[serde(rename = "json-ejson")]
    Json,
}

fn infer_type<'a>(column: &str, values: impl Iterator<Item = &'a Value>) -> ColumnType {
    let texts: Vec<String> = values.filter(|value| !is_empty(value)).map(cell_text).collect();
    let all = |test: &dyn Fn(&str) -> bool| texts.iter().all(|text| test(text));
    let unsigned = |text: &str| text.strip_prefix(['+', '-']).unwrap_or(text).to_owned();
    let has_leading_zero = |text: &String| {
        let digits = unsigned(text);
        digits.starts_with('0') && digits[1..].starts_with(|c: char| c.is_ascii_digit())
    };
    if texts.is_empty() {
        ColumnType::String
    } else if all(&|text| parse_boolean(text).is_some()) {
        ColumnType::Boolean
    } else if texts.iter().any(has_leading_zero) {
        // Codes such as postal codes would lose their zeros.
        ColumnType::String
    } else if column == "_id" && all(&|text| ObjectId::parse_str(text).is_ok()) {
        ColumnType::ObjectId
    } else if all(&|text| !unsigned(text).is_empty() && unsigned(text).bytes().all(|byte| byte.is_ascii_digit())) {
        if all(&|text| text.parse::<i32>().is_ok()) { ColumnType::Int32 } else { ColumnType::Long }
    } else if all(&|text| unsigned(text).starts_with(|c: char| c.is_ascii_digit()) && text.parse::<f64>().is_ok()) {
        ColumnType::Double
    } else if all(&|text| parse_date(text).is_some()) {
        ColumnType::Date
    } else {
        ColumnType::String
    }
}

fn is_empty(value: &Value) -> bool {
    value.is_null() || value == ""
}

fn cell_text(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        Value::Number(number) if number.is_f64() => js_number(number.as_f64().unwrap_or_default()),
        other => other.to_string(),
    }
}

fn parse_boolean(text: &str) -> Option<bool> {
    match text.to_ascii_lowercase().as_str() {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    }
}

/// As in JavaScript, a plain ISO date is UTC and a time without a zone is local.
fn parse_date(text: &str) -> Option<DateTime<Utc>> {
    let text = text.trim();
    if let Ok(date) = DateTime::parse_from_rfc3339(text).or_else(|_| DateTime::parse_from_rfc2822(text)) {
        return Some(date.to_utc());
    }
    if let Ok(date) = NaiveDate::parse_from_str(text, "%Y-%m-%d") {
        return Some(date.and_time(NaiveTime::MIN).and_utc());
    }
    let local = |time: NaiveDateTime| Local.from_local_datetime(&time).earliest().map(|time| time.to_utc());
    for date in ["%Y-%m-%d", "%Y/%m/%d", "%m/%d/%Y"] {
        for time in ["T%H:%M:%S%.f", " %H:%M:%S%.f", "T%H:%M", " %H:%M"] {
            if let Ok(parsed) = NaiveDateTime::parse_from_str(text, &format!("{date}{time}")) {
                return local(parsed);
            }
        }
        if let Ok(parsed) = NaiveDate::parse_from_str(text, date) {
            return local(parsed.and_time(NaiveTime::MIN));
        }
    }
    None
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Mapping {
    pub source_column: String,
    pub included: bool,
    pub target_field: String,
    /// Dots are part of the field name instead of a path.
    #[serde(default)]
    pub literal_field_name: bool,
    #[serde(rename = "type")]
    pub kind: ColumnType,
}

/// Build a document from a row. `columns` holds each mapping's cell index.
pub async fn map_row(
    expressions: &Expressions,
    row: &Row,
    mappings: &[Mapping],
    columns: &[Option<usize>],
    empty_policy: &str,
) -> Result<Document> {
    let mut document = Document::new();
    for (mapping, column) in mappings.iter().zip(columns) {
        let cell = column.and_then(|index| row.cells.get(index)).unwrap_or(&Value::Null);
        let value = match (is_empty(cell), empty_policy) {
            _ if !mapping.included => continue,
            (true, "omit") => continue,
            (true, "null") => Bson::Null,
            (true, _) => Bson::String(String::new()),
            (false, _) => convert(expressions, cell, mapping.kind).await?,
        };
        if mapping.literal_field_name {
            document.insert(mapping.target_field.as_str(), value);
        } else {
            set_path(&mut document, &mapping.target_field, value);
        }
    }
    Ok(document)
}

async fn convert(expressions: &Expressions, cell: &Value, kind: ColumnType) -> Result<Bson> {
    let text = cell_text(cell);
    let plain = text.trim();
    let whole = |text: &str| text.parse::<f64>().ok().filter(|value| value.fract() == 0.0);
    let (value, name) = match kind {
        ColumnType::String => return Ok(text.into()),
        ColumnType::Json => {
            return match ejson::parse(&text) {
                Ok(value) => Ok(value),
                Err(_) => expressions.value(&text, "JSON/EJSON cell").await,
            };
        }
        ColumnType::Boolean => (parse_boolean(plain).map(Bson::Boolean), "a boolean"),
        ColumnType::Int32 => {
            let value = whole(plain).filter(|value| (f64::from(i32::MIN)..=f64::from(i32::MAX)).contains(value));
            (value.map(|value| Bson::Int32(value as i32)), "an Int32")
        }
        ColumnType::Long => (plain.parse().ok().map(Bson::Int64), "a Long"),
        ColumnType::Double => {
            (plain.parse().ok().filter(|value: &f64| value.is_finite()).map(Bson::Double), "a Double")
        }
        ColumnType::Decimal128 => (plain.parse::<Decimal128>().ok().map(Bson::Decimal128), "a Decimal128"),
        ColumnType::Date => (
            parse_date(plain).map(|date| mongodb::bson::DateTime::from_millis(date.timestamp_millis()).into()),
            "a Date",
        ),
        ColumnType::ObjectId => (ObjectId::parse_str(plain).ok().map(Bson::ObjectId), "an ObjectId"),
    };
    value.ok_or_else(|| AppError::validation(format!("\"{text}\" is not {name}.")))
}

/// Set a dotted path, creating the documents on the way.
fn set_path(document: &mut Document, path: &str, value: Bson) {
    let Some((first, rest)) = path.split_once('.') else {
        document.insert(path, value);
        return;
    };
    if !matches!(document.get(first), Some(Bson::Document(_))) {
        document.insert(first, Document::new());
    }
    if let Some(Bson::Document(nested)) = document.get_mut(first) {
        set_path(nested, rest, value);
    }
}

#[cfg(test)]
mod tests {
    use mongodb::bson::doc;

    use super::*;

    fn write(directory: &Path, name: &str, content: impl AsRef<[u8]>) -> Source {
        let path = directory.join(name);
        std::fs::write(&path, content).unwrap();
        Source { path, sheet: None, delimiter: None }
    }

    #[test]
    fn previews_csv_files_with_suggested_types() {
        let directory = tempfile::tempdir().unwrap();
        let source = write(
            directory.path(),
            "a.csv",
            "\u{feff}_id;zip;n;big;d;when;ok;text\r\n64b000000000000000000001;01234;5;3000000000;1.5;2026-01-02;TRUE;\"a;\nb\"\r\n",
        );
        let preview = preview(&source).unwrap();
        assert_eq!(preview["delimiter"], ";");
        assert_eq!(preview["rows"][0]["text"], "a;\nb");
        let types: Vec<_> =
            preview["suggestedMappings"].as_array().unwrap().iter().map(|m| m["type"].as_str().unwrap()).collect();
        assert_eq!(types, ["objectId", "string", "int32", "long", "double", "date", "boolean", "string"]);
    }

    #[test]
    fn refuses_unusable_files() {
        let directory = tempfile::tempdir().unwrap();
        for (content, message) in [
            ("a,\n1,2\n", "Every source column must have a header."),
            ("a,A\n1,2\n", "Source column headers must be unique."),
            ("a,b\n1\n", "Invalid CSV row on line 2: expected 2 columns, got 1."),
        ] {
            assert_eq!(preview(&write(directory.path(), "a.csv", content)).unwrap_err().message, message);
        }
        assert!(sheet_names(&directory.path().join("a.txt")).is_err());
        assert!(preview(&write(directory.path(), "a.xlsx", "no workbook")).is_err());
    }

    #[test]
    fn reads_excel_cells() {
        use rust_xlsxwriter::{Format, Formula, Workbook};
        let directory = tempfile::tempdir().unwrap();
        let source = Source { path: directory.path().join("a.xlsx"), sheet: Some("Two".into()), delimiter: None };
        let mut workbook = Workbook::new();
        workbook.add_worksheet().write(0, 0, "other").unwrap();
        let sheet = workbook.add_worksheet().set_name("Two").unwrap();
        for (column, name) in ["n", "gap", "date", "sum"].into_iter().enumerate() {
            sheet.write(0, column as u16, name).unwrap();
        }
        sheet.write(1, 0, 5).unwrap();
        let date = Format::new().set_num_format("yyyy-mm-dd");
        sheet.write_with_format(1, 2, 25_569.5, &date).unwrap();
        sheet.write(1, 3, Formula::new("=A2+1").set_result("6")).unwrap();
        workbook.save(&source.path).unwrap();
        assert_eq!(sheet_names(&source.path).unwrap(), ["Sheet1", "Two"]);
        let row = &preview(&source).unwrap()["rows"][0];
        assert_eq!(*row, json!({ "n": 5, "gap": null, "date": "1970-01-01T12:00:00.000Z", "sum": 6 }));
        assert!(preview(&Source { sheet: Some("None".into()), ..source }).is_err());
    }

    #[tokio::test]
    async fn maps_rows_to_documents() {
        let mapping = |column: &str, target: &str, kind, literal| Mapping {
            source_column: column.into(),
            included: true,
            target_field: target.into(),
            literal_field_name: literal,
            kind,
        };
        let mappings = [
            mapping("a", "x.y", ColumnType::Int32, false),
            mapping("b", "x.z", ColumnType::Json, false),
            mapping("c", "l.f", ColumnType::Long, true),
            mapping("d", "e", ColumnType::String, false),
        ];
        let row = Row { number: 2, cells: vec![json!("7"), json!("{ k: [1] }"), json!(5), json!("")] };
        let columns = [Some(0), Some(1), Some(2), Some(3)];
        let expressions = Expressions::default();
        let document = map_row(&expressions, &row, &mappings, &columns, "null").await.unwrap();
        assert_eq!(document, doc! { "x": { "y": 7, "z": { "k": [1] } }, "l.f": 5i64, "e": null });
        let omitted = map_row(&expressions, &row, &mappings, &columns, "omit").await.unwrap();
        assert!(!omitted.contains_key("e"));
        let row = Row { number: 3, cells: vec![json!("7.5")] };
        let error = map_row(&expressions, &row, &mappings, &columns, "omit").await.unwrap_err();
        assert_eq!(error.message, "\"7.5\" is not an Int32.");
        assert_eq!(parse_date("2026-01-02T03:04:05+01:00").unwrap().timestamp(), 1_767_319_445);
        assert!(parse_date("item 1").is_none());
    }
}

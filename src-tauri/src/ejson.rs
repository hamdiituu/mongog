//! Extended JSON in the exact text forms the JavaScript `bson` library writes,
//! so the interface can parse and compare values from either backend.
use std::fmt::Write;

use mongodb::bson::{Binary, Bson, Document, spec::BinarySubtype};
use serde::Serialize;
use serde_json::{Number, Value};

use crate::util::truncate_utf8;

/// Largest document preview sent to the interface.
pub const MAX_PREVIEW_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// Display text in the style of the MongoDB shell.
    Mongosh,
    Relaxed,
    /// Keeps every BSON type.
    Canonical,
}

impl Mode {
    pub fn parse(name: &str) -> Self {
        match name {
            "mongosh" => Self::Mongosh,
            "relaxed" => Self::Relaxed,
            _ => Self::Canonical,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Envelope {
    pub ejson: String,
    pub byte_size: usize,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub full_value_id: Option<String>,
}

/// Canonical envelope for the interface, cut to a preview when it is too large.
pub fn envelope(value: &Bson, max_bytes: usize) -> Envelope {
    envelope_with_full(value, max_bytes).0
}

/// As [`envelope`], together with the complete text of an oversized value.
pub fn envelope_with_full(value: &Bson, max_bytes: usize) -> (Envelope, Option<Envelope>) {
    let ejson = pretty(value);
    let byte_size = ejson.len();
    let full = Envelope { ejson, byte_size, truncated: false, full_value_id: None };
    if byte_size <= max_bytes {
        return (full, None);
    }
    let ejson = truncate_utf8(&full.ejson, max_bytes).to_owned();
    (Envelope { ejson, byte_size, truncated: true, full_value_id: None }, Some(full))
}

/// Canonical text indented by two spaces.
pub fn pretty(value: &Bson) -> String {
    let mut out = String::new();
    write_json(&mut out, value, Mode::Canonical, Some(0));
    out
}

/// Canonical text without whitespace; equal values have equal text.
pub fn compact(value: &Bson) -> String {
    render(value, Mode::Canonical)
}

/// One-line text for exports.
pub fn render(value: &Bson, mode: Mode) -> String {
    let mut out = String::new();
    match mode {
        Mode::Mongosh => write_mongosh(&mut out, value),
        _ => write_json(&mut out, value, mode, None),
    }
    out
}

/// Parse Extended JSON. Plain whole numbers become integers, as they do in the
/// `bson` library's canonical mode.
pub fn parse(text: &str) -> Result<Bson, String> {
    let value: Value = serde_json::from_str(text).map_err(|error| error.to_string())?;
    Bson::try_from(whole_numbers_to_integers(value)).map_err(|error| error.to_string())
}

fn whole_numbers_to_integers(value: Value) -> Value {
    match value {
        Value::Number(number) => Value::Number(plain_number(number)),
        Value::Array(items) => items.into_iter().map(whole_numbers_to_integers).collect(),
        Value::Object(fields) => {
            fields.into_iter().map(|(key, value)| (key, whole_numbers_to_integers(value))).collect()
        }
        other => other,
    }
}

fn plain_number(number: Number) -> Number {
    if number.is_i64() {
        return number;
    }
    let value = number.as_f64().unwrap_or_default();
    let is_integer =
        value.fract() == 0.0 && value.abs() < i64::MAX as f64 && !(value == 0.0 && value.is_sign_negative());
    if is_integer { Number::from(value as i64) } else { Number::from_f64(value).unwrap_or(number) }
}

pub fn quoted(text: &str) -> String {
    Value::from(text).to_string()
}

/// `depth` is `None` for compact text.
fn write_json(out: &mut String, value: &Bson, mode: Mode, depth: Option<usize>) {
    let relaxed = mode == Mode::Relaxed;
    let mut wrap = |fields: &[(&str, Bson)]| {
        write_fields(out, fields.iter().map(|(key, value)| (*key, value)), Mode::Relaxed, depth);
    };
    match value {
        Bson::Null | Bson::Undefined => out.push_str("null"),
        Bson::Boolean(value) => _ = write!(out, "{value}"),
        Bson::String(text) => out.push_str(&quoted(text)),
        Bson::Int32(value) if relaxed => _ = write!(out, "{value}"),
        Bson::Int64(value) if relaxed => _ = write!(out, "{value}"),
        Bson::Double(value) if relaxed && value.is_finite() => {
            // Adding zero drops the sign of negative zero, which JSON has not.
            out.push_str(&js_number(*value + 0.0));
        }
        Bson::Int32(value) => wrap(&[("$numberInt", value.to_string().into())]),
        Bson::Int64(value) => wrap(&[("$numberLong", value.to_string().into())]),
        Bson::Double(value) => wrap(&[("$numberDouble", double_text(*value).into())]),
        Bson::Decimal128(value) => wrap(&[("$numberDecimal", value.to_string().into())]),
        Bson::ObjectId(id) => wrap(&[("$oid", id.to_hex().into())]),
        Bson::DateTime(date) => {
            let ms = date.timestamp_millis();
            let date = match iso_date(ms).filter(|_| relaxed && (0..=253_402_318_799_999).contains(&ms)) {
                Some(text) => Bson::String(text.replace(".000Z", "Z")),
                None => bson_doc("$numberLong", ms.to_string()),
            };
            wrap(&[("$date", date)]);
        }
        Bson::Binary(binary) => {
            let mut fields = Document::new();
            fields.insert("base64", base64_text(binary));
            fields.insert("subType", format!("{:02x}", u8::from(binary.subtype)));
            wrap(&[("$binary", fields.into())]);
        }
        Bson::RegularExpression(regex) => {
            let mut fields = Document::new();
            fields.insert("pattern", regex.pattern.as_str());
            fields.insert("options", regex.options.as_str());
            wrap(&[("$regularExpression", fields.into())]);
        }
        Bson::Timestamp(value) => {
            let mut fields = Document::new();
            fields.insert("t", i64::from(value.time));
            fields.insert("i", i64::from(value.increment));
            wrap(&[("$timestamp", fields.into())]);
        }
        Bson::Symbol(text) => wrap(&[("$symbol", text.as_str().into())]),
        Bson::MinKey => wrap(&[("$minKey", 1.into())]),
        Bson::MaxKey => wrap(&[("$maxKey", 1.into())]),
        Bson::JavaScriptCode(code) => wrap(&[("$code", code.as_str().into())]),
        Bson::JavaScriptCodeWithScope(code) => {
            let scope = Bson::Document(code.scope.clone());
            let code = Bson::String(code.code.clone());
            write_fields(out, [("$code", &code), ("$scope", &scope)].into_iter(), mode, depth);
        }
        Bson::DbPointer(pointer) => {
            let (namespace, id) = db_pointer(pointer);
            write_fields(out, [("$ref", &namespace), ("$id", &id)].into_iter(), mode, depth);
        }
        Bson::Array(items) => {
            let items = items.iter().map(|item| (None, item));
            write_container(out, items, ('[', ']'), mode, depth);
        }
        Bson::Document(document) => {
            write_fields(out, document.iter().map(|(key, value)| (key.as_str(), value)), mode, depth);
        }
    }
}

fn write_fields<'a>(
    out: &mut String,
    fields: impl Iterator<Item = (&'a str, &'a Bson)>,
    mode: Mode,
    depth: Option<usize>,
) {
    write_container(out, fields.map(|(key, value)| (Some(key), value)), ('{', '}'), mode, depth);
}

fn write_container<'a>(
    out: &mut String,
    items: impl Iterator<Item = (Option<&'a str>, &'a Bson)>,
    (open, close): (char, char),
    mode: Mode,
    depth: Option<usize>,
) {
    out.push(open);
    let inner = depth.map(|depth| depth + 1);
    let mut empty = true;
    for (key, value) in items {
        if !std::mem::take(&mut empty) {
            out.push(',');
        }
        new_line(out, inner);
        if let Some(key) = key {
            out.push_str(&quoted(key));
            out.push_str(if depth.is_some() { ": " } else { ":" });
        }
        write_json(out, value, mode, inner);
    }
    if !empty {
        new_line(out, depth);
    }
    out.push(close);
}

fn new_line(out: &mut String, depth: Option<usize>) {
    if let Some(depth) = depth {
        out.push('\n');
        out.extend(std::iter::repeat_n("  ", depth));
    }
}

fn bson_doc(key: &str, value: impl Into<Bson>) -> Bson {
    let mut document = Document::new();
    document.insert(key, value);
    document.into()
}

/// The crate exposes the pointer's fields only through its serialized form.
fn db_pointer(pointer: &mongodb::bson::DbPointer) -> (Bson, Bson) {
    let json = Bson::DbPointer(pointer.clone()).into_canonical_extjson();
    let id = json["$dbPointer"]["$id"]["$oid"].as_str().unwrap_or_default();
    let id = mongodb::bson::oid::ObjectId::parse_str(id).map_or(Bson::Null, Bson::ObjectId);
    (json["$dbPointer"]["$ref"].as_str().unwrap_or_default().into(), id)
}

pub fn base64_text(binary: &Binary) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(&binary.bytes)
}

/// `Date.prototype.toISOString`; `None` outside the dates JavaScript has.
pub fn iso_date(ms: i64) -> Option<String> {
    const DAY: i64 = 86_400_000;
    if ms.abs() > 8_640_000_000_000_000 {
        return None;
    }
    let (days, time) = (ms.div_euclid(DAY), ms.rem_euclid(DAY));
    // Civil date from a day count (Howard Hinnant's algorithm).
    let shifted = days + 719_468;
    let era = shifted.div_euclid(146_097);
    let day_of_era = shifted.rem_euclid(146_097);
    let year_of_era = (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_index = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_index + 2) / 5 + 1;
    let month = if month_index < 10 { month_index + 3 } else { month_index - 9 };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    let year = match year {
        0..=9999 => format!("{year:04}"),
        _ => format!("{}{:06}", if year < 0 { '-' } else { '+' }, year.abs()),
    };
    let (hour, minute) = (time / 3_600_000, time / 60_000 % 60);
    let (second, ms) = (time / 1000 % 60, time % 1000);
    Some(format!("{year}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{ms:03}Z"))
}

/// `String(number)` in JavaScript, except that negative zero keeps its sign.
pub fn js_number(value: f64) -> String {
    if value.is_nan() {
        return "NaN".into();
    }
    if value.is_infinite() {
        return if value > 0.0 { "Infinity" } else { "-Infinity" }.into();
    }
    if (1e-6..1e21).contains(&value.abs()) || value == 0.0 {
        return value.to_string();
    }
    let text = format!("{value:e}");
    if text.contains("e-") { text } else { text.replace('e', "e+") }
}

/// Text inside `$numberDouble`: whole numbers keep one decimal place.
fn double_text(value: f64) -> String {
    let text = js_number(value);
    if value.fract() == 0.0 && !text.contains('e') { format!("{text}.0") } else { text }
}

fn write_mongosh(out: &mut String, value: &Bson) {
    match value {
        Bson::Null => out.push_str("null"),
        Bson::Undefined => out.push_str("undefined"),
        Bson::Boolean(value) => _ = write!(out, "{value}"),
        Bson::String(text) => out.push_str(&quoted(text)),
        Bson::Int32(value) => _ = write!(out, "{value}"),
        Bson::Double(value) => out.push_str(&js_number(*value)),
        Bson::Decimal128(value) => _ = write!(out, "{value}"),
        Bson::Int64(value) => _ = write!(out, "Long(\"{value}\")"),
        Bson::DateTime(date) => {
            let ms = date.timestamp_millis();
            _ = write!(out, "ISODate(\"{}\")", iso_date(ms).unwrap_or_else(|| ms.to_string()));
        }
        Bson::ObjectId(id) => _ = write!(out, "ObjectId(\"{id}\")"),
        Bson::Binary(binary) => match uuid_text(binary) {
            Some(uuid) => _ = write!(out, "UUID(\"{uuid}\")"),
            None => _ = write!(out, "BinData({}, \"{}\")", u8::from(binary.subtype), base64_text(binary)),
        },
        Bson::RegularExpression(regex) => {
            _ = write!(out, "BSONRegExp({}, {})", quoted(&regex.pattern), quoted(&regex.options));
        }
        Bson::Timestamp(value) => _ = write!(out, "Timestamp({{ t: {}, i: {} }})", value.time, value.increment),
        Bson::MinKey => out.push_str("MinKey()"),
        Bson::MaxKey => out.push_str("MaxKey()"),
        Bson::JavaScriptCode(code) => _ = write!(out, "Code({})", quoted(code)),
        Bson::JavaScriptCodeWithScope(code) => {
            _ = write!(out, "Code({}, ", quoted(&code.code));
            write_mongosh(out, &Bson::Document(code.scope.clone()));
            out.push(')');
        }
        Bson::Symbol(text) => _ = write!(out, "BSONSymbol({})", quoted(text)),
        Bson::DbPointer(pointer) => {
            let (namespace, id) = db_pointer(pointer);
            _ = write!(out, "DBRef({namespace}, ");
            write_mongosh(out, &id);
            out.push(')');
        }
        Bson::Array(items) if items.is_empty() => out.push_str("[]"),
        Bson::Array(items) => {
            for (index, item) in items.iter().enumerate() {
                out.push_str(if index == 0 { "[" } else { ", " });
                write_mongosh(out, item);
            }
            out.push(']');
        }
        Bson::Document(document) if document.is_empty() => out.push_str("{}"),
        Bson::Document(document) => match db_ref(document) {
            Some(arguments) => {
                out.push_str("DBRef(");
                for (index, argument) in arguments.iter().enumerate() {
                    out.push_str(if index == 0 { "" } else { ", " });
                    write_mongosh(out, argument);
                }
                out.push(')');
            }
            None => {
                for (index, (key, value)) in document.iter().enumerate() {
                    out.push_str(if index == 0 { "{ " } else { ", " });
                    out.push_str(&if is_identifier(key) { key.clone() } else { quoted(key) });
                    out.push_str(": ");
                    write_mongosh(out, value);
                }
                out.push_str(" }");
            }
        },
    }
}

/// `DBRef` arguments when a document is one: collection, id, database, fields.
pub fn db_ref(document: &Document) -> Option<Vec<Bson>> {
    let (Bson::String(collection), id) = (document.get("$ref")?, document.get("$id")?) else { return None };
    let mut arguments = vec![collection.clone().into(), id.clone()];
    let database = document.get("$db").cloned();
    let fields: Document = document
        .iter()
        .filter(|(key, _)| !matches!(key.as_str(), "$ref" | "$id" | "$db"))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    if database.is_some() || !fields.is_empty() {
        arguments.push(database.unwrap_or(Bson::Undefined));
    }
    if !fields.is_empty() {
        arguments.push(fields.into());
    }
    Some(arguments)
}

pub fn uuid_text(binary: &Binary) -> Option<String> {
    (binary.subtype == BinarySubtype::Uuid)
        .then(|| uuid::Uuid::from_slice(&binary.bytes).ok())
        .flatten()
        .map(|uuid| uuid.to_string())
}

pub fn is_identifier(key: &str) -> bool {
    let mut chars = key.chars();
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '$';
    chars.next().is_some_and(|c| word(c) && !c.is_ascii_digit()) && chars.all(word)
}

#[cfg(test)]
mod tests {
    use mongodb::bson::{DateTime, Timestamp, bson, doc, oid::ObjectId};

    use super::*;

    #[test]
    fn numbers_match_javascript() {
        let cases = [
            (1.0, "1.0"),
            (-0.0, "-0.0"),
            (0.1, "0.1"),
            (1e21, "1e+21"),
            (1.5e300, "1.5e+300"),
            (1e-7, "1e-7"),
            (0.000001, "0.000001"),
            (123456789012345680000.0, "123456789012345680000.0"),
            (f64::NAN, "NaN"),
            (f64::NEG_INFINITY, "-Infinity"),
        ];
        for (value, text) in cases {
            assert_eq!(compact(&value.into()), format!("{{\"$numberDouble\":\"{text}\"}}"));
        }
        assert_eq!(render(&bson!([1.0, -0.0, 2.5, 1i64]), Mode::Relaxed), "[1,0,2.5,1]");
    }

    #[test]
    fn canonical_text_round_trips() {
        let value = Bson::Document(doc! {
            "_id": ObjectId::parse_str("64b000000000000000000001").unwrap(),
            "n": 1, "l": 2i64, "d": 1.0, "text": "a\"\n\u{1f}ğ", "nothing": null, "empty": {}, "list": [], "deep": [{ "a": [1] }],
            "when": DateTime::from_millis(-1), "stamp": Timestamp { time: 4_294_967_295, increment: 1 },
            "bin": Binary { subtype: BinarySubtype::Generic, bytes: vec![1, 2] },
        });
        assert_eq!(parse(&pretty(&value)).unwrap(), value);
        assert_eq!(parse(&compact(&value)).unwrap(), value);
        assert_eq!(
            pretty(&bson!({ "a": [1, {}], "b": [] })),
            "{\n  \"a\": [\n    {\n      \"$numberInt\": \"1\"\n    },\n    {}\n  ],\n  \"b\": []\n}"
        );
    }

    #[test]
    fn plain_numbers_become_the_smallest_integer() {
        let parsed = parse("[1, 1.0, 3000000000, 1.5, 1e30, -0.0]").unwrap();
        let expected = [1.into(), 1.into(), Bson::Int64(3_000_000_000), 1.5.into(), 1e30.into(), (-0.0).into()];
        for (index, expected) in expected.iter().enumerate() {
            let actual = &parsed.as_array().unwrap()[index];
            // Extended JSON has no integer width, so compare the written text.
            assert_eq!(render(actual, Mode::Canonical), render(expected, Mode::Canonical), "item {index}");
        }
        assert!(parse("{a: 1}").is_err());
        assert!(parse(r#"{"$oid": "nope"}"#).is_err());
    }

    #[test]
    fn dates_match_javascript() {
        assert_eq!(iso_date(0).unwrap(), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_date(951_782_400_000).unwrap(), "2000-02-29T00:00:00.000Z");
        assert_eq!(iso_date(-1).unwrap(), "1969-12-31T23:59:59.999Z");
        assert_eq!(iso_date(253_402_300_800_000).unwrap(), "+010000-01-01T00:00:00.000Z");
        let relaxed = |ms| render(&DateTime::from_millis(ms).into(), Mode::Relaxed);
        assert_eq!(relaxed(1000), r#"{"$date":"1970-01-01T00:00:01Z"}"#);
        assert_eq!(relaxed(1001), r#"{"$date":"1970-01-01T00:00:01.001Z"}"#);
        assert_eq!(relaxed(-1), r#"{"$date":{"$numberLong":"-1"}}"#);
    }

    #[test]
    fn shell_text() {
        let id = ObjectId::parse_str("64b000000000000000000001").unwrap();
        let value =
            doc! { "_id": id, "n": 2i64, "d": 1.0, "a b": [1, "x"], "ref": { "$ref": "users", "$id": 1 }, "e": {} };
        assert_eq!(
            render(&value.into(), Mode::Mongosh),
            r#"{ _id: ObjectId("64b000000000000000000001"), n: Long("2"), d: 1, "a b": [1, "x"], ref: DBRef("users", 1), e: {} }"#
        );
    }

    #[test]
    fn oversized_values_are_previews() {
        let value = Bson::String("ğ".repeat(100));
        let (preview, full) = envelope_with_full(&value, 50);
        assert!(preview.truncated && preview.ejson.len() <= 50 && preview.byte_size == 202);
        assert_eq!(full.unwrap().ejson, quoted(&"ğ".repeat(100)));
        assert_eq!(envelope_with_full(&value, 202).1, None);
    }
}

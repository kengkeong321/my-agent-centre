//! JavaScript semantics the ported modules depend on, so their outputs match the JS byte for byte:
//! UTF-16 lengths and slices (String.prototype.length / slice), the whitespace set of `\s` and trim(),
//! truthiness, String(v), Number#toString, JSON.stringify (key order and number format included),
//! a JSON.parse that accepts lone surrogate escapes, Date.parse for ISO timestamps, and a Map that keeps
//! insertion order the way a JS Map does.
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashMap};

// ───── Strings (UTF-16 units) ────────────────────────────────────────────────────
/// `s.length`: UTF-16 code units.
pub fn len16(s: &str) -> usize {
    if s.is_ascii() {
        s.len()
    } else {
        s.encode_utf16().count()
    }
}

/// `s.slice(start, end)` in UTF-16 units (indices already clamped by the caller to 0..=len). A cut through
/// a surrogate pair becomes U+FFFD (JS would keep the lone surrogate, which a Rust String cannot hold).
pub fn slice16(s: &str, start: usize, end: usize) -> String {
    if s.is_ascii() {
        let e = end.min(s.len());
        let b = start.min(e);
        return s[b..e].to_string();
    }
    let units: Vec<u16> = s.encode_utf16().collect();
    let e = end.min(units.len());
    let b = start.min(e);
    String::from_utf16_lossy(&units[b..e])
}

/// Byte offset of UTF-16 index `u` in `s` (clamped to the end; inside a pair: the pair's start).
pub fn byte_of16(s: &str, u: usize) -> usize {
    if s.is_ascii() {
        return u.min(s.len());
    }
    let mut n = 0;
    for (b, c) in s.char_indices() {
        let w = c.len_utf16();
        if n + w > u {
            return b;
        }
        n += w;
    }
    s.len()
}

/// UTF-16 index of byte offset `b` (a char boundary) in `s`.
pub fn u16_of_byte(s: &str, b: usize) -> usize {
    if s.is_ascii() {
        return b.min(s.len());
    }
    len16(&s[..b.min(s.len())])
}

/// Incremental byte -> UTF-16 index conversion for increasing offsets over one text.
pub struct Utf16Cursor<'a> {
    s: &'a str,
    byte: usize,
    unit: usize,
    ascii: bool,
}

impl<'a> Utf16Cursor<'a> {
    pub fn new(s: &'a str) -> Self {
        Self { s, byte: 0, unit: 0, ascii: s.is_ascii() }
    }
    pub fn at(&mut self, b: usize) -> usize {
        if self.ascii {
            return b;
        }
        if b < self.byte {
            self.byte = 0;
            self.unit = 0;
        }
        self.unit += len16(&self.s[self.byte..b]);
        self.byte = b;
        self.unit
    }
}

/// The characters of JS `\s` and String.prototype.trim (WhiteSpace and LineTerminator).
pub fn is_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'..='\u{200A}'
            | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}' | '\u{FEFF}'
    )
}

/// The same set as a regex class body (for the `regex` crate).
pub const SPACE_CLASS: &str = r"\t\n\x{0B}\x{0C}\r\x{20}\x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}";

pub fn trim(s: &str) -> &str {
    s.trim_matches(is_space)
}
pub fn trim_end(s: &str) -> &str {
    s.trim_end_matches(is_space)
}
pub fn trim_start(s: &str) -> &str {
    s.trim_start_matches(is_space)
}

/// `s.replace(/\s+/g, ' ')`.
pub fn collapse_space(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_space = false;
    for c in s.chars() {
        if is_space(c) {
            if !in_space {
                out.push(' ');
            }
            in_space = true;
        } else {
            out.push(c);
            in_space = false;
        }
    }
    out
}
// ─────────────────────────────────────────────────────────

// ───── Values ────────────────────────────────────────────────────
/// JS truthiness of a property read (None = undefined).
pub fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().map(|x| x != 0.0 && !x.is_nan()).unwrap_or(false),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// `v.k` on any value: a property of an object, else undefined (None).
pub fn get<'a>(v: Option<&'a Value>, k: &str) -> Option<&'a Value> {
    v.and_then(|o| o.as_object()).and_then(|o| o.get(k))
}

/// `a || b` for property reads.
pub fn or<'a>(a: Option<&'a Value>, b: Option<&'a Value>) -> Option<&'a Value> {
    if truthy(a) {
        a
    } else {
        b
    }
}

/// `String(v)` (None = undefined).
pub fn to_string(v: Option<&Value>) -> String {
    match v {
        None => "undefined".into(),
        Some(v) => value_to_string(v),
    }
}

/// `String(v)` for a present value.
pub fn value_to_string(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => number_to_string(n),
        Value::String(s) => s.clone(),
        Value::Array(a) => a
            .iter()
            .map(|e| if e.is_null() { String::new() } else { value_to_string(e) })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// `String(v || '')`.
pub fn str_or_empty(v: Option<&Value>) -> String {
    if truthy(v) {
        to_string(v)
    } else {
        String::new()
    }
}

/// A Number the way JS holds it (integers past 2^53 lose precision as they do in JS).
pub fn number_f64(n: &serde_json::Number) -> f64 {
    if let Some(i) = n.as_i64() {
        i as f64
    } else if let Some(u) = n.as_u64() {
        u as f64
    } else {
        n.as_f64().unwrap_or(f64::NAN)
    }
}

pub fn number_to_string(n: &serde_json::Number) -> String {
    if let Some(i) = n.as_i64() {
        if i.unsigned_abs() <= (1u64 << 53) {
            return i.to_string();
        }
    }
    if let Some(u) = n.as_u64() {
        if u <= (1u64 << 53) {
            return u.to_string();
        }
    }
    f64_to_string(number_f64(n))
}

/// Number.prototype.toString() for a double.
pub fn f64_to_string(x: f64) -> String {
    if x.is_nan() {
        return "NaN".into();
    }
    if x == 0.0 {
        return "0".into();
    }
    if x.is_infinite() {
        return if x > 0.0 { "Infinity".into() } else { "-Infinity".into() };
    }
    let neg = x < 0.0;
    let e = format!("{:e}", x.abs()); // shortest round-trip digits: "1.2345e-7"
    let (mant, exp) = e.split_once('e').unwrap_or((e.as_str(), "0"));
    let digits: String = mant.chars().filter(|c| *c != '.').collect();
    let exp: i64 = exp.parse().unwrap_or(0);
    let k = digits.len() as i64;
    let n = exp + 1;
    let mut out = String::new();
    if neg {
        out.push('-');
    }
    if k <= n && n <= 21 {
        out.push_str(&digits);
        out.extend(std::iter::repeat_n('0', (n - k) as usize));
    } else if 0 < n && n <= 21 {
        out.push_str(&digits[..n as usize]);
        out.push('.');
        out.push_str(&digits[n as usize..]);
    } else if -6 < n && n <= 0 {
        out.push_str("0.");
        out.extend(std::iter::repeat_n('0', (-n) as usize));
        out.push_str(&digits);
    } else {
        out.push_str(&digits[..1]);
        if k > 1 {
            out.push('.');
            out.push_str(&digits[1..]);
        }
        out.push('e');
        out.push(if n >= 1 { '+' } else { '-' });
        out.push_str(&(n - 1).abs().to_string());
    }
    out
}

/// A JS number as a JSON value: integral values as integers (JSON.stringify writes 5, not 5.0); NaN and
/// infinities become null as JSON.stringify writes them.
pub fn num(x: f64) -> Value {
    if x.is_finite() && x.fract() == 0.0 && x.abs() <= 9_007_199_254_740_992.0 {
        if x == 0.0 {
            return Value::from(0);
        }
        return Value::from(x as i64);
    }
    serde_json::Number::from_f64(x).map(Value::Number).unwrap_or(Value::Null)
}

/// ToNumber of a present value (for `Math.max(a || 0, b || 0)`).
pub fn to_number(v: Option<&Value>) -> f64 {
    match v {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        Some(Value::Number(n)) => number_f64(n),
        Some(Value::String(s)) => string_to_number(s),
        Some(Value::Array(a)) => match a.len() {
            0 => 0.0,
            1 => to_number(Some(&Value::String(value_to_string(&a[0])))),
            _ => f64::NAN,
        },
        Some(Value::Object(_)) => f64::NAN,
    }
}

fn string_to_number(s: &str) -> f64 {
    let t = trim(s);
    if t.is_empty() {
        return 0.0;
    }
    let radix = |p: &str, r: u32| u64::from_str_radix(p, r).map(|v| v as f64).unwrap_or(f64::NAN);
    if let Some(h) = t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) {
        return radix(h, 16);
    }
    if let Some(o) = t.strip_prefix("0o").or_else(|| t.strip_prefix("0O")) {
        return radix(o, 8);
    }
    if let Some(b) = t.strip_prefix("0b").or_else(|| t.strip_prefix("0B")) {
        return radix(b, 2);
    }
    match t {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    let ok = t.chars().all(|c| c.is_ascii_digit() || matches!(c, '.' | 'e' | 'E' | '+' | '-'));
    if !ok {
        return f64::NAN;
    }
    t.parse::<f64>().unwrap_or(f64::NAN)
}

/// Object.keys order: array-index keys ascending, then the others in insertion order.
pub fn keys(m: &Map<String, Value>) -> Vec<&String> {
    let index = |k: &str| -> Option<u32> {
        if k == "0" {
            return Some(0);
        }
        if k.is_empty() || k.starts_with('0') || !k.bytes().all(|b| b.is_ascii_digit()) || k.len() > 10 {
            return None;
        }
        k.parse::<u64>().ok().filter(|n| *n < 4_294_967_295).map(|n| n as u32)
    };
    let mut ints: Vec<(u32, &String)> = Vec::new();
    let mut rest: Vec<&String> = Vec::new();
    for k in m.keys() {
        match index(k) {
            Some(n) => ints.push((n, k)),
            None => rest.push(k),
        }
    }
    if ints.is_empty() {
        return rest;
    }
    ints.sort_by_key(|(n, _)| *n);
    ints.into_iter().map(|(_, k)| k).chain(rest).collect()
}

/// Compares two strings by UTF-16 code units, as Array.prototype.sort does.
pub fn cmp16(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}
// ─────────────────────────────────────────────────────────

// ───── JSON ────────────────────────────────────────────────────
/// A JSON string literal as JSON.stringify writes it.
pub fn quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0C}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// JSON.stringify(v) (indent None) or JSON.stringify(v, null, indent).
pub fn stringify(v: &Value, indent: Option<&str>) -> String {
    let mut out = String::new();
    write_json(&mut out, v, indent, "");
    out
}

fn write_json(out: &mut String, v: &Value, indent: Option<&str>, cur: &str) {
    match v {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => {
            let x = number_f64(n);
            if x.is_finite() {
                out.push_str(&number_to_string(n))
            } else {
                out.push_str("null")
            }
        }
        Value::String(s) => out.push_str(&quote(s)),
        Value::Array(a) => {
            if a.is_empty() {
                out.push_str("[]");
                return;
            }
            out.push('[');
            let inner = indent.map(|i| format!("{cur}{i}"));
            for (n, e) in a.iter().enumerate() {
                if n > 0 {
                    out.push(',');
                }
                if let Some(inner) = &inner {
                    out.push('\n');
                    out.push_str(inner);
                }
                write_json(out, e, indent, inner.as_deref().unwrap_or(""));
            }
            if indent.is_some() {
                out.push('\n');
                out.push_str(cur);
            }
            out.push(']');
        }
        Value::Object(m) => {
            if m.is_empty() {
                out.push_str("{}");
                return;
            }
            out.push('{');
            let inner = indent.map(|i| format!("{cur}{i}"));
            for (n, k) in keys(m).into_iter().enumerate() {
                if n > 0 {
                    out.push(',');
                }
                if let Some(inner) = &inner {
                    out.push('\n');
                    out.push_str(inner);
                }
                out.push_str(&quote(k));
                out.push(':');
                if indent.is_some() {
                    out.push(' ');
                }
                write_json(out, &m[k.as_str()], indent, inner.as_deref().unwrap_or(""));
            }
            if indent.is_some() {
                out.push('\n');
                out.push_str(cur);
            }
            out.push('}');
        }
    }
}

/// JSON.parse: None where it would throw. JS accepts a lone surrogate escape ("\ud83d", which a cut
/// emoji leaves behind); serde_json does not, so such escapes are read as U+FFFD instead of failing the
/// whole record. serde_json's nesting limit (128) is lower than V8's.
pub fn parse(s: &str) -> Option<Value> {
    match serde_json::from_str::<Value>(s) {
        Ok(v) => Some(v),
        Err(_) if s.contains("\\u") || s.contains("\\U") => {
            let fixed = fix_lone_surrogates(s)?;
            serde_json::from_str::<Value>(&fixed).ok()
        }
        Err(_) => None,
    }
}

/// Rewrites lone surrogate \u escapes to �; None when there were none (nothing to retry).
fn fix_lone_surrogates(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let hex4 = |i: usize| -> Option<u32> {
        let h = s.get(i..i + 4)?;
        if h.bytes().all(|c| c.is_ascii_hexdigit()) {
            u32::from_str_radix(h, 16).ok()
        } else {
            None
        }
    };
    let mut out = String::with_capacity(s.len());
    let mut changed = false;
    let mut i = 0;
    let mut last = 0;
    while i < b.len() {
        if b[i] == b'\\' && i + 1 < b.len() {
            if b[i + 1] == b'u' {
                if let Some(v) = hex4(i + 2) {
                    if (0xD800..0xDC00).contains(&v) {
                        let pair = b.get(i + 6) == Some(&b'\\')
                            && b.get(i + 7) == Some(&b'u')
                            && hex4(i + 8).map(|l| (0xDC00..0xE000).contains(&l)).unwrap_or(false);
                        if pair {
                            i += 12;
                            continue;
                        }
                        out.push_str(&s[last..i]);
                        out.push_str("\\ufffd");
                        changed = true;
                        i += 6;
                        last = i;
                        continue;
                    }
                    if (0xDC00..0xE000).contains(&v) {
                        out.push_str(&s[last..i]);
                        out.push_str("\\ufffd");
                        changed = true;
                        i += 6;
                        last = i;
                        continue;
                    }
                }
            }
            i += 2;
            continue;
        }
        i += 1;
    }
    if !changed {
        return None;
    }
    out.push_str(&s[last..]);
    Some(out)
}

/// `JSON.parse('"' + body + '"')` for a string body matched by a regex: None where it throws.
pub fn parse_string_body(body: &str) -> Option<String> {
    match parse(&format!("\"{body}\"")) {
        Some(Value::String(s)) => Some(s),
        _ => None,
    }
}
// ─────────────────────────────────────────────────────────

// ───── Dates ────────────────────────────────────────────────────
/// Date.parse for the ECMAScript date-time string format (what Claude writes: 2026-10-02T10:00:00.000Z):
/// date-only forms are UTC, a date-time with no offset is local time. Also accepts a space for the T and
/// any number of fraction digits, as V8 does. Other legacy formats V8 guesses at answer None (NaN).
pub fn date_parse(s: &str) -> Option<f64> {
    let b = s.as_bytes();
    let mut i = 0;
    let digits = |i: &mut usize, n: usize| -> Option<i64> {
        let part = s.get(*i..*i + n)?;
        if !part.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        *i += n;
        part.parse().ok()
    };
    let year = if matches!(b.first(), Some(b'+') | Some(b'-')) {
        let neg = b[0] == b'-';
        i = 1;
        let y = digits(&mut i, 6)?;
        if neg && y == 0 {
            return None;
        }
        if neg {
            -y
        } else {
            y
        }
    } else {
        digits(&mut i, 4)?
    };
    let (mut month, mut day) = (1, 1);
    if b.get(i) == Some(&b'-') {
        i += 1;
        month = digits(&mut i, 2)?;
        if b.get(i) == Some(&b'-') {
            i += 1;
            day = digits(&mut i, 2)?;
        }
    }
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let (mut h, mut mi, mut sec, mut ms) = (0i64, 0i64, 0i64, 0f64);
    let mut has_time = false;
    let mut offset: Option<i64> = None; // minutes east of UTC
    if matches!(b.get(i), Some(b'T') | Some(b't') | Some(b' ')) && i + 1 < b.len() {
        i += 1;
        has_time = true;
        h = digits(&mut i, 2)?;
        if b.get(i) != Some(&b':') {
            return None;
        }
        i += 1;
        mi = digits(&mut i, 2)?;
        if b.get(i) == Some(&b':') {
            i += 1;
            sec = digits(&mut i, 2)?;
            if b.get(i) == Some(&b'.') {
                i += 1;
                let start = i;
                while i < b.len() && b[i].is_ascii_digit() {
                    i += 1;
                }
                if i == start {
                    return None;
                }
                let frac = &s[start..i.min(start + 3)];
                let scale = 10f64.powi(3 - frac.len() as i32);
                ms = frac.parse::<f64>().ok()? * scale;
            }
        }
        if h > 24 || mi > 59 || sec > 59 || (h == 24 && (mi > 0 || sec > 0 || ms > 0.0)) {
            return None;
        }
        match b.get(i) {
            Some(b'Z') | Some(b'z') => {
                offset = Some(0);
                i += 1;
            }
            Some(b'+') | Some(b'-') => {
                let sign = if b[i] == b'-' { -1 } else { 1 };
                i += 1;
                let oh = digits(&mut i, 2)?;
                if b.get(i) == Some(&b':') {
                    i += 1;
                }
                let om = digits(&mut i, 2)?;
                if oh > 23 || om > 59 {
                    return None;
                }
                offset = Some(sign * (oh * 60 + om));
            }
            _ => {}
        }
    }
    if i != b.len() {
        return None;
    }
    let days = days_from_civil(year, month, day);
    let local_ms = (days * 86_400 + h * 3600 + mi * 60 + sec) as f64 * 1000.0 + ms;
    let utc = match (has_time, offset) {
        (false, _) => local_ms,
        (true, Some(off)) => local_ms - (off * 60_000) as f64,
        (true, None) => local_ms - local_offset_ms(local_ms),
    };
    if utc.abs() > 8.64e15 {
        return None;
    }
    Some(utc)
}

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = (if y >= 0 { y } else { y - 399 }) / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// The local zone's offset (ms) for a wall-clock time given as ms since the epoch in local terms.
fn local_offset_ms(local_ms: f64) -> f64 {
    use chrono::{Local, Offset, TimeZone};
    let secs = (local_ms / 1000.0).floor() as i64;
    let Some(naive) = chrono::DateTime::from_timestamp(secs, 0).map(|d| d.naive_utc()) else { return 0.0 };
    match Local.offset_from_local_datetime(&naive).earliest() {
        Some(off) => off.fix().local_minus_utc() as f64 * 1000.0,
        None => Local.offset_from_utc_datetime(&naive).fix().local_minus_utc() as f64 * 1000.0,
    }
}

/// Date.now().
pub fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}
// ─────────────────────────────────────────────────────────

// ───── Map keys / ordered map ────────────────────────────────────────────────────
/// A JS Map key from a property read: strings are themselves; undefined and other types get a prefix
/// no string id has, so `undefined`, `1` and `"1"` stay three different keys as they are in a Map.
pub fn map_key(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        None => "\u{0}undefined".into(),
        Some(v) => format!("\u{0}{}", stringify(v, None)),
    }
}

/// A Map with JS Map ordering: insertion order, a set on an existing key keeps its place.
#[derive(Debug, Clone)]
pub struct OrderedMap<V> {
    map: HashMap<String, (u64, V)>,
    order: BTreeMap<u64, String>,
    seq: u64,
}

impl<V> Default for OrderedMap<V> {
    fn default() -> Self {
        Self { map: HashMap::new(), order: BTreeMap::new(), seq: 0 }
    }
}

impl<V> OrderedMap<V> {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn len(&self) -> usize {
        self.map.len()
    }
    pub fn is_empty(&self) -> bool {
        self.map.is_empty()
    }
    pub fn get(&self, k: &str) -> Option<&V> {
        self.map.get(k).map(|(_, v)| v)
    }
    pub fn contains_key(&self, k: &str) -> bool {
        self.map.contains_key(k)
    }
    pub fn set(&mut self, k: String, v: V) {
        if let Some(e) = self.map.get_mut(&k) {
            e.1 = v;
            return;
        }
        self.seq += 1;
        self.order.insert(self.seq, k.clone());
        self.map.insert(k, (self.seq, v));
    }
    pub fn delete(&mut self, k: &str) -> bool {
        match self.map.remove(k) {
            Some((seq, _)) => {
                self.order.remove(&seq);
                true
            }
            None => false,
        }
    }
    /// The oldest key.
    pub fn first_key(&self) -> Option<&String> {
        self.order.values().next()
    }
    pub fn keys(&self) -> impl Iterator<Item = &String> {
        self.order.values()
    }
    pub fn iter(&self) -> impl Iterator<Item = (&String, &V)> {
        self.order.values().filter_map(move |k| self.map.get(k).map(|(_, v)| (k, v)))
    }
    pub fn clear(&mut self) {
        self.map.clear();
        self.order.clear();
    }
}
// ─────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn numbers_print_as_js() {
        let cases = [
            (1.0, "1"), (1.5, "1.5"), (-0.0, "0"), (1e21, "1e+21"), (1e20, "100000000000000000000"),
            (1e-7, "1e-7"), (0.000001, "0.000001"), (123.456, "123.456"), (1.2345e-10, "1.2345e-10"), (f64::NAN, "NaN"),
        ];
        for (x, s) in cases {
            assert_eq!(f64_to_string(x), s, "{x}");
        }
    }

    #[test]
    fn stringify_matches_json_stringify() {
        let v: Value = serde_json::from_str(r#"{"b":1.0,"2":[],"1":{"x":"a\nb\u0001"},"a":[1,{"c":null}]}"#).unwrap();
        assert_eq!(stringify(&v, None), r#"{"1":{"x":"a\nb\u0001"},"2":[],"b":1,"a":[1,{"c":null}]}"#);
        assert_eq!(stringify(&json!({"a": [1, {}], "b": {}}), Some("  ")), "{\n  \"a\": [\n    1,\n    {}\n  ],\n  \"b\": {}\n}");
    }

    #[test]
    fn parse_accepts_lone_surrogates() {
        assert_eq!(parse(r#"{"a":"x\ud83d"}"#), Some(json!({"a": "x\u{fffd}"})));
        assert_eq!(parse(r#"{"a":"😀"}"#), Some(json!({"a": "😀"})));
        assert_eq!(parse(r#"{"a":"\\ud83d"}"#), Some(json!({"a": "\\ud83d"})));
        assert_eq!(parse("{bad"), None);
    }

    #[test]
    fn dates_parse_as_js() {
        assert_eq!(date_parse("2026-10-02T10:00:00.000Z"), Some(1_790_935_200_000.0));
        assert_eq!(date_parse("1970-01-01"), Some(0.0));
        assert_eq!(date_parse("2026-10-02T10:00:00+02:00"), Some(1_790_928_000_000.0));
        assert_eq!(date_parse("nope"), None);
        assert_eq!(date_parse(""), None);
    }

    #[test]
    fn utf16_slices() {
        assert_eq!(len16("a😀b"), 4);
        assert_eq!(slice16("a😀b", 0, 3), "a😀");
        assert_eq!(slice16("a😀b", 0, 2), "a\u{fffd}");
        assert_eq!(byte_of16("a😀b", 3), 5);
        assert_eq!(u16_of_byte("a😀b", 5), 3);
    }
}

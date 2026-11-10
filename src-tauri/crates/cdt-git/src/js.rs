//! The JavaScript value rules the ported modules rely on. The page's arguments reach every method as
//! they are (main/ipc.js), so `String(x || '')`, `Number(x)` and truthiness decide what a method sees;
//! these helpers give the same answers on serde_json values. `None` stands for `undefined` (a missing
//! argument or key), `Some(Value::Null)` for `null`.
use serde_json::Value;
use std::cmp::Ordering;

pub static NULL: Value = Value::Null;

// ───── Coercion ────────────────────────────────────────────────────
/// `!!v`
pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|f| f != 0.0 && !f.is_nan()).unwrap_or(true),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}
pub fn truthy_opt(v: Option<&Value>) -> bool {
    v.map(truthy).unwrap_or(false)
}

/// Number.prototype.toString for the values that occur here.
pub fn num_str(f: f64) -> String {
    if f.is_nan() {
        "NaN".into()
    } else if f.is_infinite() {
        if f > 0.0 { "Infinity".into() } else { "-Infinity".into() }
    } else if f == f.trunc() && f.abs() < 1e21 {
        format!("{}", f as i64)
    } else {
        format!("{f}")
    }
}

/// `String(v)`
pub fn string(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => match (n.as_i64(), n.as_u64()) {
            (Some(i), _) => i.to_string(),
            (_, Some(u)) => u.to_string(),
            _ => num_str(n.as_f64().unwrap_or(f64::NAN)),
        },
        Value::String(s) => s.clone(),
        Value::Array(a) => a.iter().map(|x| if x.is_null() { String::new() } else { string(x) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}
/// `String(v)` where v may be undefined.
pub fn string_opt(v: Option<&Value>) -> String {
    v.map(string).unwrap_or_else(|| "undefined".into())
}
/// `String(v || '')`
pub fn str_or(v: Option<&Value>) -> String {
    match v {
        Some(x) if truthy(x) => string(x),
        _ => String::new(),
    }
}

/// `Number(v)`
pub fn number(v: Option<&Value>) -> f64 {
    let Some(v) = v else { return f64::NAN };
    match v {
        Value::Null => 0.0,
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) => str_number(s),
        Value::Array(a) => match a.len() {
            0 => 0.0,
            1 => str_number(&string(&a[0])),
            _ => f64::NAN,
        },
        Value::Object(_) => f64::NAN,
    }
}
fn str_number(s: &str) -> f64 {
    let t = s.trim();
    if t.is_empty() {
        return 0.0;
    }
    match t {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    let lower = t.to_ascii_lowercase();
    for (p, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if let Some(d) = lower.strip_prefix(p) {
            return u64::from_str_radix(d, radix).map(|n| n as f64).unwrap_or(f64::NAN);
        }
    }
    if t.chars().any(|c| c.is_alphabetic() && c != 'e' && c != 'E') {
        return f64::NAN;
    }
    t.parse::<f64>().unwrap_or(f64::NAN)
}

/// A number as JSON: an integer when it is one (Date.now(), counts), else a float; NaN is null.
pub fn jnum(f: f64) -> Value {
    if f.is_finite() && f == f.trunc() && f.abs() < 9.007_199_254_740_992e15 {
        Value::from(f as i64)
    } else {
        serde_json::Number::from_f64(f).map(Value::Number).unwrap_or(Value::Null)
    }
}

/// `v.k` on a value that may be undefined; a primitive or an array has no such key.
pub fn field<'a>(v: Option<&'a Value>, k: &str) -> Option<&'a Value> {
    v.and_then(|v| v.get(k))
}
/// `Array.isArray(v) ? v : []`
pub fn array(v: Option<&Value>) -> &[Value] {
    match v {
        Some(Value::Array(a)) => a,
        _ => &[],
    }
}

/// `s.slice(0, n)` on UTF-16 code units, near enough: n characters.
pub fn take_chars(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// `encodeURIComponent(s)`
pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// `Date.parse(s)` for the ISO 8601 times GitHub sends; NaN when it is not one.
pub fn date_parse(v: Option<&Value>) -> f64 {
    let Some(Value::String(s)) = v else { return f64::NAN };
    chrono::DateTime::parse_from_rfc3339(s.trim()).map(|d| d.timestamp_millis() as f64).unwrap_or(f64::NAN)
}

/// Milliseconds since the epoch (Date.now()).
pub fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0).floor()
}
// ─────────────────────────────────────────────────────────

// ───── localeCompare ────────────────────────────────────────────────────
// An approximation of ICU's root collation, which String.prototype.localeCompare uses: whitespace,
// then punctuation and symbols, then digits, then letters A-Z ignoring case; case only breaks ties
// (lower before upper), and not at all with sensitivity 'base'.
const PUNCT: &str = "_-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
fn key(c: char) -> (u8, u32) {
    if c.is_whitespace() {
        (0, c as u32)
    } else if let Some(i) = PUNCT.find(c) {
        (1, i as u32)
    } else if c.is_ascii_digit() {
        (2, c as u32)
    } else if c.is_alphabetic() {
        (3, c.to_lowercase().next().map(|l| l as u32).unwrap_or(c as u32))
    } else {
        (1, 100 + c as u32)
    }
}
/// `a.localeCompare(b, undefined, { sensitivity: 'base' })`
pub fn locale_cmp_base(a: &str, b: &str) -> Ordering {
    let ka: Vec<_> = a.chars().map(key).collect();
    let kb: Vec<_> = b.chars().map(key).collect();
    ka.cmp(&kb)
}
/// `a.localeCompare(b)`
pub fn locale_cmp(a: &str, b: &str) -> Ordering {
    locale_cmp_base(a, b).then_with(|| {
        let ta: Vec<bool> = a.chars().map(char::is_uppercase).collect();
        let tb: Vec<bool> = b.chars().map(char::is_uppercase).collect();
        ta.cmp(&tb)
    })
}
// ─────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn coercions() {
        assert_eq!(str_or(Some(&json!(null))), "");
        assert_eq!(str_or(Some(&json!(5))), "5");
        assert_eq!(string_opt(None), "undefined");
        assert_eq!(string(&json!([1, null, "a"])), "1,,a");
        assert!(number(Some(&json!("x"))).is_nan());
        assert_eq!(number(Some(&json!(" 12 "))), 12.0);
        assert_eq!(number(Some(&json!(null))), 0.0);
        assert_eq!(num_str(2.5), "2.5");
        assert_eq!(encode_uri_component("ann.lee@example.com"), "ann.lee%40example.com");
        assert_eq!(locale_cmp_base("Bantu2U-Holdings", "bantu2udev1"), Ordering::Less);
        assert_eq!(locale_cmp_base("Me", "me"), Ordering::Equal);
        assert_eq!(locale_cmp("a", "A"), Ordering::Less);
    }
}

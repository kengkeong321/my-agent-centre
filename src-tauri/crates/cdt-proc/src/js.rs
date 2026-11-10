//! JavaScript value rules the ported modules lean on: truthiness, String(x), Number(x), x | 0, and
//! numbers that serialize the way JSON.stringify writes them (1024, not 1024.0). The page sends raw
//! JSON, so the Rust side has to coerce it exactly as the JS modules did.
use serde_json::Value;

// ───── Coercions ────────────────────────────────────────────────────
/// `!!v`
pub fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().map(|f| f != 0.0 && !f.is_nan()).unwrap_or(false),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// `String(v)`; None is `undefined`.
pub fn string(v: Option<&Value>) -> String {
    match v {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => number_string(n.as_f64().unwrap_or(0.0)),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(a)) => a
            .iter()
            .map(|x| if x.is_null() { String::new() } else { string(Some(x)) })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
    }
}

/// A truthy value as String(v), anything else as "" (the `String(x || '')` idiom).
pub fn string_or_empty(v: Option<&Value>) -> String {
    if truthy(v) {
        string(v)
    } else {
        String::new()
    }
}

fn number_string(f: f64) -> String {
    if f.is_nan() {
        "NaN".into()
    } else if f.is_infinite() {
        if f > 0.0 { "Infinity".into() } else { "-Infinity".into() }
    } else if f.fract() == 0.0 && f.abs() < 1e21 {
        format!("{}", f as i128)
    } else {
        format!("{f}")
    }
}

/// `Number(v)`; None is `undefined` (NaN).
pub fn number(v: Option<&Value>) -> f64 {
    match v {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => {
            if *b { 1.0 } else { 0.0 }
        }
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => string_number(s),
        Some(Value::Array(_)) => string_number(&string(v)),
        Some(Value::Object(_)) => f64::NAN,
    }
}

fn string_number(s: &str) -> f64 {
    let t = s.trim();
    if t.is_empty() {
        return 0.0;
    }
    let (neg, body) = match t.as_bytes()[0] {
        b'-' => (true, &t[1..]),
        b'+' => (false, &t[1..]),
        _ => (false, t),
    };
    let lower = body.to_ascii_lowercase();
    let radix = [("0x", 16), ("0o", 8), ("0b", 2)].iter().find(|(p, _)| lower.starts_with(p));
    if let Some((p, r)) = radix {
        // A sign in front of 0x is NaN in JS.
        if t.starts_with(['-', '+']) {
            return f64::NAN;
        }
        return u64::from_str_radix(&lower[p.len()..], *r).map(|n| n as f64).unwrap_or(f64::NAN);
    }
    let f = if body == "Infinity" {
        f64::INFINITY
    } else if body.chars().all(|c| c.is_ascii_digit() || matches!(c, '.' | 'e' | 'E' | '+' | '-')) {
        body.parse::<f64>().unwrap_or(f64::NAN)
    } else {
        f64::NAN
    };
    if neg { -f } else { f }
}

/// `x | 0`
pub fn int32(f: f64) -> i32 {
    if !f.is_finite() {
        return 0;
    }
    let m = f.trunc().rem_euclid(4_294_967_296.0);
    (m as u64 as u32) as i32
}

/// `Number.isInteger(v)` for a JSON value (no coercion).
pub fn is_integer(v: Option<&Value>) -> bool {
    match v {
        Some(Value::Number(n)) => n.as_f64().map(|f| f.is_finite() && f.fract() == 0.0).unwrap_or(false),
        _ => false,
    }
}

/// A number the way JSON.stringify writes it: integral values without a fraction.
pub fn num(f: f64) -> Value {
    if f.is_finite() && f.fract() == 0.0 && f.abs() <= 9_007_199_254_740_991.0 {
        Value::from(f as i64)
    } else if f.is_finite() {
        Value::from(f)
    } else {
        Value::Null
    }
}

/// `a.localeCompare(b)` for plain names, close to ICU's root collation: case and punctuation weigh
/// less than letters, punctuation sorts before digits before letters, and lower case goes first on a tie.
pub fn locale_compare(a: &str, b: &str) -> std::cmp::Ordering {
    fn class(c: char) -> u8 {
        if c.is_alphabetic() {
            2
        } else if c.is_numeric() {
            1
        } else {
            0
        }
    }
    let key = |s: &str| -> Vec<(u8, String)> { s.chars().map(|c| (class(c), c.to_lowercase().collect())).collect() };
    key(a).cmp(&key(b)).then_with(|| {
        // Tertiary: lower case before upper case at the first difference.
        for (x, y) in a.chars().zip(b.chars()) {
            if x != y {
                return y.is_lowercase().cmp(&x.is_lowercase());
            }
        }
        a.len().cmp(&b.len())
    })
}

/// UTF-16 length, which is what `.length` and `.slice()` count.
pub fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// The last `n` UTF-16 units of s (`s.slice(-n)`), never splitting a character.
pub fn tail(s: &str, n: usize) -> String {
    let mut count = 0;
    let mut start = s.len();
    for (i, c) in s.char_indices().rev() {
        count += c.len_utf16();
        if count > n {
            break;
        }
        start = i;
    }
    s[start..].to_string()
}

/// The first `n` UTF-16 units of s (`s.slice(0, n)`), never splitting a character.
pub fn head(s: &str, n: usize) -> String {
    let mut count = 0;
    let mut end = 0;
    for (i, c) in s.char_indices() {
        count += c.len_utf16();
        if count > n {
            break;
        }
        end = i + c.len_utf8();
    }
    s[..end].to_string()
}
// ─────────────────────────────────────────────────────────

// ───── Streaming UTF-8 ────────────────────────────────────────────────────
/// Decodes byte chunks as UTF-8 without breaking a character that straddles two chunks (node-pty's and
/// Node's string decoder do the same); invalid bytes become U+FFFD.
#[derive(Default)]
pub struct Utf8Stream {
    carry: Vec<u8>,
}

impl Utf8Stream {
    pub fn push(&mut self, chunk: &[u8]) -> String {
        let mut bytes = std::mem::take(&mut self.carry);
        bytes.extend_from_slice(chunk);
        // An incomplete sequence at the end waits for the next chunk.
        let mut keep = 0;
        for back in 1..=bytes.len().min(3) {
            let b = bytes[bytes.len() - back];
            if b & 0xC0 == 0x80 {
                continue; // continuation byte, look further back
            }
            let need = if b >= 0xF0 {
                4
            } else if b >= 0xE0 {
                3
            } else if b >= 0xC0 {
                2
            } else {
                1
            };
            if need > back {
                keep = back;
            }
            break;
        }
        let split = bytes.len() - keep;
        self.carry = bytes[split..].to_vec();
        String::from_utf8_lossy(&bytes[..split]).into_owned()
    }

    /// What is left at the end of the stream.
    pub fn end(&mut self) -> String {
        let rest = std::mem::take(&mut self.carry);
        String::from_utf8_lossy(&rest).into_owned()
    }
}
// ─────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn coercions_match_js() {
        assert!(!truthy(Some(&json!(""))));
        assert!(truthy(Some(&json!([]))));
        assert_eq!(string(Some(&json!(12))), "12");
        assert_eq!(string(Some(&json!(1.5))), "1.5");
        assert_eq!(string(None), "undefined");
        assert_eq!(number(Some(&json!(" 80 "))), 80.0);
        assert!(number(Some(&json!("8x"))).is_nan());
        assert_eq!(number(Some(&json!(null))), 0.0);
        assert_eq!(int32(100.7), 100);
        assert_eq!(int32(f64::NAN), 0);
        assert_eq!(int32(4_294_967_297.0), 1);
        assert_eq!(num(1024.0), json!(1024));
        assert_eq!(tail("abcdef", 2), "ef");
        assert_eq!(head("abcdef", 2), "ab");
        assert_eq!(locale_compare("github", "plugin:x"), std::cmp::Ordering::Less);
        assert_eq!(locale_compare("a", "B"), std::cmp::Ordering::Less);
        assert_eq!(locale_compare("a", "A"), std::cmp::Ordering::Less);
    }

    #[test]
    fn utf8_split_across_chunks() {
        let s = "é€😀".as_bytes();
        let mut d = Utf8Stream::default();
        let mut out = String::new();
        for b in s {
            out.push_str(&d.push(&[*b]));
        }
        out.push_str(&d.end());
        assert_eq!(out, "é€😀");
    }
}

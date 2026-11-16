//! Port of renderer/lib/search-query.js, the query logic cdt-fs search.rs uses: the regular expression a
//! query builds, the include / exclude glob filters, finding matches in a file's text and replacing
//! them. Offsets, columns and lengths are UTF-16 code units, as the page (Monaco) counts them and sends
//! them back. RegExp semantics come from jsregex (see its divergence list).
use crate::js::{self, Utf16Cursor};
use crate::jsregex::{JsMatch, JsRegex};
use crate::record_facts::re;
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::sync::LazyLock;

/// Characters of the line kept before a match in a result row.
pub const PREVIEW_BEFORE: usize = 40;
/// Characters of the line shown at most.
pub const PREVIEW_MAX: usize = 250;

/// `s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')`.
pub fn escape_re(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if ".*+?^${}()|[]\\".contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

// ───── Query ────────────────────────────────────────────────────
/// `{ ok: false, error, empty }`: empty when there was no query.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuildError {
    pub error: String,
    pub empty: bool,
}

static MESSAGE_PREFIX: LazyLock<regex::Regex> =
    LazyLock::new(|| re(r"^Invalid regular expression: /[^\n\r\x{2028}\x{2029}]*/[a-z]*: "));

/// The query as a RegExp. o: { query, regex, matchCase, wholeWord }. A regex that does not compile, or
/// one that matches the empty string (it would match everywhere), answers an error.
pub fn build_regex(o: &Value) -> Result<JsRegex, BuildError> {
    let q = match o.get("query") {
        None | Some(Value::Null) => String::new(),
        Some(v) => js::value_to_string(v),
    };
    if q.is_empty() {
        return Err(BuildError { error: String::new(), empty: true });
    }
    let regex = js::truthy(o.get("regex"));
    let mut src = if regex { q } else { escape_re(&q) };
    // \b only works next to word characters: a whole-word search for "-x" checks the edges by hand.
    if js::truthy(o.get("wholeWord")) {
        src = format!(r"(?<![\p{{L}}\p{{N}}_])(?:{src})(?![\p{{L}}\p{{N}}_])");
    }
    let flags = format!("g{}{}u", if js::truthy(o.get("matchCase")) { "" } else { "i" }, if regex { "m" } else { "" });
    let re = match JsRegex::new(&src, &flags) {
        Ok(r) => r,
        Err(e) => {
            // The u flag is stricter than plain JS regex: fall back for patterns written without it in mind.
            match JsRegex::new(&src.replace(r"\p{L}\p{N}", r"\w"), &flags.replacen('u', "", 1)) {
                Ok(r) => r,
                Err(_) => {
                    let msg = MESSAGE_PREFIX.replace(&e, "");
                    return Err(BuildError { error: format!("Invalid regular expression: {msg}"), empty: false });
                }
            }
        }
    };
    if re.test("") {
        return Err(BuildError { error: "This expression matches empty text, so it would match everywhere.".into(), empty: false });
    }
    Ok(re)
}
// ─────────────────────────────────────────────────────────

// ───── Globs ────────────────────────────────────────────────────
/// One glob as a RegExp source over a posix relative path. ** spans folders, * and ? stay inside one,
/// {a,b} picks one. A glob with no slash matches a name at any depth (VS Code's "*.js" means every
/// .js file); a glob naming a folder ("src", "src/") also matches everything inside it.
pub fn glob_source(g: &str) -> Option<String> {
    let mut s = js::trim(g).replace('\\', "/");
    if s.is_empty() {
        return None;
    }
    let any_depth = !s.contains('/') || s.starts_with("**/");
    if let Some(x) = s.strip_prefix("./") {
        s = x.to_string();
    }
    s = s.trim_start_matches('/').to_string();
    while let Some(x) = s.strip_prefix("**/") {
        s = x.to_string();
    }
    let dir_only = s.ends_with('/');
    let s: Vec<char> = s.trim_end_matches('/').chars().collect();
    let mut out = String::new();
    let mut brace = 0;
    let mut i = 0;
    while i < s.len() {
        let c = s[i];
        if c == '*' {
            if s.get(i + 1) == Some(&'*') {
                i += 1;
                if s.get(i + 1) == Some(&'/') {
                    i += 1;
                    out.push_str("(?:[^/]*/)*");
                } else {
                    out.push_str(".*");
                }
            } else {
                out.push_str("[^/]*");
            }
        } else if c == '?' {
            out.push_str("[^/]");
        } else if c == '{' {
            brace += 1;
            out.push_str("(?:");
        } else if c == '}' && brace > 0 {
            brace -= 1;
            out.push(')');
        } else if c == ',' && brace > 0 {
            out.push('|');
        } else {
            out.push_str(&escape_re(&c.to_string()));
        }
        i += 1;
    }
    if brace > 0 {
        return None;
    }
    Some(format!("{}{out}{}", if any_depth { "(?:^|/)" } else { "^" }, if dir_only { "/" } else { "(?:/|$)" }))
}

/// Splits the "files to include / exclude" box: commas separate globs, except inside {a,b}.
pub fn split_globs(list: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut depth = 0;
    for c in list.chars() {
        if c == '{' {
            depth += 1;
        }
        if c == '}' && depth > 0 {
            depth -= 1;
        }
        if c == ',' && depth == 0 {
            out.push(std::mem::take(&mut cur));
        } else {
            cur.push(c);
        }
    }
    out.push(cur);
    out.into_iter().map(|s| js::trim(&s).to_string()).filter(|s| !s.is_empty()).collect()
}

/// A test for relative posix paths: true when any glob in the list matches.
#[derive(Debug, Clone)]
pub struct GlobMatcher(JsRegex);

impl GlobMatcher {
    pub fn test(&self, rel: &str) -> bool {
        self.0.test(&rel.replace('\\', "/"))
    }
}

/// An empty list answers None, which callers read as "no filter". caseless: Windows paths compare
/// without case.
pub fn glob_matcher(list: &str, caseless: bool) -> Option<GlobMatcher> {
    let srcs: Vec<String> = split_globs(list).iter().filter_map(|g| glob_source(g)).collect();
    if srcs.is_empty() {
        return None;
    }
    JsRegex::new(&srcs.join("|"), if caseless { "i" } else { "" }).ok().map(GlobMatcher)
}
// ─────────────────────────────────────────────────────────

// ───── Matching ────────────────────────────────────────────────────
/// `{ matches, more }`.
#[derive(Debug, Clone, PartialEq)]
pub struct Found {
    pub matches: Vec<Value>,
    pub more: bool,
}

impl Found {
    pub fn to_value(&self) -> Value {
        json!({ "matches": self.matches, "more": self.more })
    }
}

fn next_char_end(t: &str, at: usize) -> usize {
    at + t[at..].chars().next().map(|c| c.len_utf8()).unwrap_or(1)
}

/// Every match of re in text from the start (JS: a g regex with lastIndex 0), empty matches skipped.
fn each_match(t: &str, re: &JsRegex, mut f: impl FnMut(&JsMatch) -> bool) {
    let mut pos = 0;
    while pos <= t.len() {
        let Some(m) = re.exec_at(t, pos) else { break };
        if m.end == m.start {
            // lastIndex++ past an empty match.
            pos = next_char_end(t, m.end);
            continue;
        }
        pos = m.end;
        if !f(&m) {
            break;
        }
    }
}

fn groups_value(t: &str, re: &JsRegex, m: &JsMatch, row: &mut Map<String, Value>) {
    if re.group_count() == 0 {
        return;
    }
    let groups: Vec<Value> = m.groups.iter().map(|g| g.map(|(a, b)| json!(&t[a..b])).unwrap_or(Value::Null)).collect();
    row.insert("groups".into(), Value::Array(groups));
    if let Some(named) = re.named(t, m) {
        // A group that did not take part is undefined in JS; null here, so `name in named` still holds.
        let o: Map<String, Value> = named.into_iter().map(|(k, v)| (k, v.map(|s| json!(s)).unwrap_or(Value::Null))).collect();
        row.insert("named".into(), Value::Object(o));
    }
}

/// Every match of re in text, up to max: { line, col (1-based, as Monaco counts), len, offset, text (the
/// matched text), preview (the line around it), pcol (the match's index in preview), clipped (the
/// preview starts mid-line), groups / named (a regex's captures) }. A match spanning lines is shown on
/// its first line. more: true when max cut the list short.
pub fn find_in_text(text: &str, re: &JsRegex, max: usize) -> Found {
    let units: Vec<u16> = text.encode_utf16().collect();
    let mut starts = vec![0usize];
    starts.extend(units.iter().enumerate().filter(|(_, u)| **u == 0x0A).map(|(i, _)| i + 1));
    let mut cur = Utf16Cursor::new(text);
    let mut out = Vec::new();
    let mut more = false;
    each_match(text, re, |m| {
        if out.len() >= max {
            more = true;
            return false;
        }
        let index = cur.at(m.start);
        let li = starts.partition_point(|s| *s <= index).saturating_sub(1);
        let ls = starts[li];
        let mut le = if li + 1 < starts.len() { starts[li + 1] - 1 } else { units.len() };
        if le > ls && units[le - 1] == 0x0D {
            le -= 1;
        }
        let col = index - ls;
        let from = col.saturating_sub(PREVIEW_BEFORE);
        let a = (ls + from).min(units.len());
        let b = le.min(ls + from + PREVIEW_MAX).max(a);
        let mut preview = &units[a..b];
        let mut pcol = col - from;
        // Leading indentation says nothing in a result row.
        let lead = if from == 0 {
            preview.iter().take_while(|u| char::from_u32(**u as u32).map(js::is_space).unwrap_or(false)).count()
        } else {
            0
        };
        let cut = lead.min(pcol);
        preview = &preview[cut.min(preview.len())..];
        pcol -= cut;
        let matched = &text[m.start..m.end];
        let mut row = Map::new();
        row.insert("line".into(), json!(li + 1));
        row.insert("col".into(), json!(col + 1));
        row.insert("len".into(), json!(js::len16(matched)));
        row.insert("offset".into(), json!(index));
        row.insert("text".into(), json!(matched));
        row.insert("preview".into(), json!(String::from_utf16_lossy(preview)));
        row.insert("pcol".into(), json!(pcol));
        row.insert("clipped".into(), json!(from > 0));
        // The captures, so the page can preview a regex replacement ($1) without the file's text.
        groups_value(text, re, m, &mut row);
        out.push(Value::Object(row));
        true
    });
    Found { matches: out, more }
}

/// One match's captures: `{ text, groups, named }`.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Capture {
    pub text: String,
    pub groups: Vec<Option<String>>,
    pub named: Option<Vec<(String, Option<String>)>>,
}

impl Capture {
    /// From a findInText row (or any { text, groups, named } object).
    pub fn from_value(m: &Value) -> Capture {
        let s = |v: &Value| if v.is_null() { None } else { Some(js::value_to_string(v)) };
        Capture {
            text: m.get("text").map(js::value_to_string).unwrap_or_else(|| "undefined".into()),
            groups: m.get("groups").and_then(|g| g.as_array()).map(|a| a.iter().map(s).collect()).unwrap_or_default(),
            named: m.get("named").and_then(|n| n.as_object()).map(|o| o.iter().map(|(k, v)| (k.clone(), s(v))).collect()),
        }
    }
}

/// What one match becomes. A plain search inserts the replacement literally (a "$" stays a "$"). A
/// regex search expands $$, $&, $1…$99 and $<name> as String.replace does, from the match's own
/// captures: re-running the expression on the matched text alone would lose its lookarounds.
pub fn replacement_for(m: &Capture, replacement: &str, regex: bool) -> String {
    if !regex {
        return replacement.to_string();
    }
    let r: Vec<char> = replacement.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < r.len() {
        if r[i] != '$' || i + 1 >= r.len() {
            out.push(r[i]);
            i += 1;
            continue;
        }
        let next = r[i + 1];
        if next == '$' {
            out.push('$');
            i += 2;
        } else if next == '&' {
            out.push_str(&m.text);
            i += 2;
        } else if next == '<' {
            match r[i + 2..].iter().position(|c| *c == '>') {
                Some(p) => {
                    let name: String = r[i + 2..i + 2 + p].iter().collect();
                    let all: String = r[i..i + 3 + p].iter().collect();
                    let hit = m.named.as_ref().and_then(|n| n.iter().find(|(k, _)| *k == name));
                    match hit {
                        Some((_, v)) => out.push_str(v.as_deref().unwrap_or("")),
                        None => out.push_str(&all),
                    }
                    i += 3 + p;
                }
                None => {
                    out.push('$');
                    i += 1;
                }
            }
        } else if next.is_ascii_digit() {
            let two = r.get(i + 2).filter(|c| c.is_ascii_digit()).copied();
            let num: String = std::iter::once(next).chain(two).collect();
            let all = format!("${num}");
            // $12 is group 12 when there are that many, else group 1 followed by "2".
            let mut n: usize = num.parse().unwrap_or(0);
            let mut rest = String::new();
            if n > m.groups.len() && num.len() == 2 {
                n = next.to_digit(10).unwrap_or(0) as usize;
                rest = two.map(|c| c.to_string()).unwrap_or_default();
            }
            if n < 1 || n > m.groups.len() {
                out.push_str(&all);
            } else {
                out.push_str(m.groups[n - 1].as_deref().unwrap_or(""));
                out.push_str(&rest);
            }
            i += 1 + num.chars().count();
        } else {
            out.push('$');
            i += 1;
        }
    }
    out
}

/// replacementFor with m as the page holds it (a findInText row).
pub fn replacement_for_value(m: &Value, replacement: &str, regex: bool) -> String {
    replacement_for(&Capture::from_value(m), replacement, regex)
}

/// `{ text, count }`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Replaced {
    pub text: String,
    pub count: usize,
}

/// Replaces every match in text, or only those at the given offsets (UTF-16; a single result row, a
/// file with dismissed rows).
pub fn replace_text(text: &str, re: &JsRegex, replacement: &str, regex: bool, offsets: Option<&[i64]>) -> Replaced {
    let only: Option<HashSet<i64>> = offsets.map(|o| o.iter().copied().collect());
    let mut cur = Utf16Cursor::new(text);
    let mut count = 0;
    let mut out = String::new();
    let mut last = 0;
    each_match(text, re, |m| {
        let index = cur.at(m.start) as i64;
        if let Some(only) = &only {
            if !only.contains(&index) {
                return true;
            }
        }
        let cap = Capture {
            text: text[m.start..m.end].to_string(),
            groups: m.groups.iter().map(|g| g.map(|(a, b)| text[a..b].to_string())).collect(),
            named: re.named(text, m).map(|n| n.into_iter().map(|(k, v)| (k, v.map(str::to_string))).collect()),
        };
        out.push_str(&text[last..m.start]);
        out.push_str(&replacement_for(&cap, replacement, regex));
        last = m.end;
        count += 1;
        true
    });
    out.push_str(&text[last..]);
    Replaced { text: out, count }
}
// ─────────────────────────────────────────────────────────

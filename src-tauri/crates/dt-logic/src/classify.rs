//! Turns a tool call into a state name plus a one-line detail, using
//! config.stateRules.
use crate::js;
use crate::jsregex::JsRegex;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

/// What a tool call draws as: `{ state, detail }`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Class {
    pub state: String,
    pub detail: String,
}

impl Class {
    pub fn to_value(&self) -> Value {
        json!({ "state": self.state, "detail": self.detail })
    }
}

/// Anything that classifies a tool call: the config-driven [`Classifier`], or a closure (tests).
pub trait Classify: Send + Sync {
    fn classify(&self, tool: &str, input: &Value) -> Class;
}

impl<F: Fn(&str, &Value) -> Class + Send + Sync> Classify for F {
    fn classify(&self, tool: &str, input: &Value) -> Class {
        self(tool, input)
    }
}

// ───── Rules ────────────────────────────────────────────────────
/// One compiled stateRules entry: the rule as written (`rule`, with `match` defaulted to {}), its regex
/// (None when it has none, or it did not compile), and `broken` when it did not compile.
#[derive(Debug)]
pub struct Rule {
    pub rule: Value,
    pub re: Option<JsRegex>,
    pub broken: bool,
    /// lastIndex of a g / y regex, which RegExp#test moves between calls as it does in JS.
    last_index: Mutex<usize>,
}

impl Rule {
    fn field(&self, k: &str) -> Option<&Value> {
        js::get(self.rule.get("match"), k)
    }
}

/// A rule whose regex does not compile never matches, and is reported: bad gets { index, state, regex,
/// error } for each, and the log says which rule it was, so a typo in config.json is not silent.
pub fn compile_rules(rules: &Value, bad: &mut Vec<Value>) -> Vec<Rule> {
    let Some(list) = rules.as_array() else { return Vec::new() };
    list.iter()
        .enumerate()
        .map(|(index, r)| {
            let m = r.get("match");
            let mut re = None;
            let mut broken = false;
            if js::truthy(m) && js::truthy(js::get(m, "regex")) {
                let src = js::to_string(js::get(m, "regex"));
                let flags = if js::truthy(js::get(m, "flags")) { js::to_string(js::get(m, "flags")) } else { "i".into() };
                match JsRegex::new(&src, &flags) {
                    Ok(x) => re = Some(x),
                    Err(e) => {
                        broken = true;
                        let state = r.get("state").cloned();
                        let mut b = serde_json::Map::new();
                        b.insert("index".into(), json!(index));
                        if let Some(s) = &state {
                            b.insert("state".into(), s.clone());
                        }
                        b.insert("regex".into(), js::get(m, "regex").cloned().unwrap_or(Value::Null));
                        b.insert("error".into(), Value::String(e.clone()));
                        bad.push(Value::Object(b));
                        eprintln!(
                            "config.json stateRules[{index}] ({}): bad regex, the rule never matches: {e}",
                            js::to_string(state.as_ref())
                        );
                    }
                }
            }
            let mut rule = match r {
                Value::Object(o) => o.clone(),
                _ => serde_json::Map::new(),
            };
            let matched = if js::truthy(m) { m.cloned().unwrap_or(json!({})) } else { json!({}) };
            rule.insert("match".into(), matched);
            Rule { rule: Value::Object(rule), re, broken, last_index: Mutex::new(0) }
        })
        .collect()
}
// ─────────────────────────────────────────────────────────

// ───── Detail ────────────────────────────────────────────────────
/// The last two parts of a path, joined with '/'.
pub fn short_path(p: &str) -> String {
    let parts: Vec<&str> = p.split(['\\', '/']).filter(|s| !s.is_empty()).collect();
    parts[parts.len().saturating_sub(2)..].join("/")
}

/// One line: whitespace runs become one space, cut to n UTF-16 units with an ellipsis.
pub fn clip(s: &str, n: usize) -> String {
    let collapsed = js::collapse_space(s);
    let one = js::trim(&collapsed);
    if js::len16(one) > n {
        format!("{}…", js::slice16(one, 0, n.saturating_sub(1)))
    } else {
        one.to_string()
    }
}

/// clip with the JS default length (90).
pub fn clip90(s: &str) -> String {
    clip(s, 90)
}

/// A tool call in a few words: its command, file, pattern or MCP tool (config.detailFields).
pub fn detail_of(tool: &str, input: &Value, config: &Value) -> String {
    let empty = json!({});
    let input = if js::truthy(Some(input)) { input } else { &empty };
    let at = |k: &str| js::get(Some(input), k);
    if tool.starts_with("mcp__") {
        let mut parts = tool.split("__");
        parts.next();
        let server = parts.next().unwrap_or("");
        let name = parts.next().unwrap_or("");
        let server = server.strip_prefix("claude_ai_").unwrap_or(server);
        return clip90(&format!("{server} · {name}"));
    }
    if tool == "Grep" && js::truthy(at("pattern")) {
        let inside = if js::truthy(at("path")) { format!(" in {}", short_path(&js::to_string(at("path")))) } else { String::new() };
        return clip90(&format!("\"{}\"{inside}", js::to_string(at("pattern"))));
    }
    if (tool == "Agent" || tool == "Task") && (js::truthy(at("subagent_type")) || js::truthy(at("description"))) {
        let kind = if js::truthy(at("subagent_type")) { js::to_string(at("subagent_type")) } else { "agent".into() };
        return clip90(&format!("{kind}: {}", js::str_or_empty(at("description"))));
    }
    if let Some(fields) = config.get("detailFields").and_then(|f| f.as_array()) {
        for f in fields {
            let key = js::value_to_string(f);
            if let Some(Value::String(v)) = at(&key) {
                if !js::trim(v).is_empty() {
                    return clip90(&if key.ends_with("path") { short_path(v) } else { v.clone() });
                }
            }
        }
    }
    String::new()
}
// ─────────────────────────────────────────────────────────

// ───── Classifier ────────────────────────────────────────────────────
struct Inner {
    config: Value,
    rules: Vec<Rule>,
    bad: Vec<Value>,
}

/// `makeClassifier(config)`: cheap to clone, shared across threads.
#[derive(Clone)]
pub struct Classifier(Arc<Inner>);

/// makeClassifier(config).
pub fn make_classifier(config: &Value) -> Classifier {
    let mut bad = Vec::new();
    let rules = compile_rules(config.get("stateRules").unwrap_or(&Value::Null), &mut bad);
    Classifier(Arc::new(Inner { config: config.clone(), rules, bad }))
}

impl Classifier {
    /// classify.badRules: { index, state, regex, error } for each rule whose regex did not compile.
    pub fn bad_rules(&self) -> &[Value] {
        &self.0.bad
    }

    pub fn rules(&self) -> &[Rule] {
        &self.0.rules
    }

    /// classify(tool, input).
    pub fn classify(&self, tool: &str, input: &Value) -> Class {
        let config = &self.0.config;
        let detail = detail_of(tool, input, config);
        for r in &self.0.rules {
            if r.broken {
                continue;
            }
            if js::truthy(r.field("tool")) {
                let listed = match r.field("tool") {
                    Some(Value::Array(a)) => a.iter().any(|t| t.as_str() == Some(tool)),
                    Some(t) => t.as_str() == Some(tool),
                    None => false,
                };
                if !listed {
                    continue;
                }
            }
            if js::truthy(r.field("toolPrefix")) && !tool.starts_with(&js::to_string(r.field("toolPrefix"))) {
                continue;
            }
            if let Some(re) = &r.re {
                let key = if js::truthy(r.field("inputField")) { js::to_string(r.field("inputField")) } else { "command".into() };
                let v = js::get(Some(input), &key);
                let Some(Value::String(v)) = v else { continue };
                let hit = match r.last_index.lock() {
                    Ok(mut li) => re.test_stateful(v, &mut li),
                    Err(p) => re.test_stateful(v, &mut p.into_inner()),
                };
                if !hit {
                    continue;
                }
            }
            return Class { state: js::to_string(r.rule.get("state")), detail };
        }
        let state = if js::truthy(config.get("fallbackState")) { js::to_string(config.get("fallbackState")) } else { "running".into() };
        Class { state, detail }
    }
}

impl Classify for Classifier {
    fn classify(&self, tool: &str, input: &Value) -> Class {
        Classifier::classify(self, tool, input)
    }
}
// ─────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    // ───── Ported from test/classify.test.js ────────────────────────────────────────────────────
    #[test]
    fn a_bad_regex_is_reported_never_matches_and_never_throws() {
        let classify = make_classifier(&json!({
            "fallbackState": "running",
            "stateRules": [
                { "match": { "tool": ["Bash"], "inputField": "command", "regex": "(unclosed" }, "state": "testing" },
                { "match": { "tool": ["Bash"], "inputField": "command", "regex": "^\\s*git\\s" }, "state": "git" },
                { "match": { "tool": ["Read"] }, "state": "reading" },
            ],
        }));
        let bad: Vec<(Value, Value, Value)> =
            classify.bad_rules().iter().map(|b| (b["index"].clone(), b["state"].clone(), b["regex"].clone())).collect();
        assert_eq!(bad, vec![(json!(0), json!("testing"), json!("(unclosed"))]);
        assert_eq!(classify.bad_rules()[0]["error"], json!("Invalid regular expression: /(unclosed/i: Unterminated group"));
        assert_eq!(classify.classify("Bash", &json!({ "command": "(unclosed" })).state, "running");
        assert_eq!(classify.classify("Bash", &json!({ "command": "git status" })).state, "git");
        assert_eq!(classify.classify("Read", &json!({ "file_path": "C:/a/b/c.txt" })).state, "reading");
        assert_eq!(classify.classify("Bash", &json!({})).state, "running");
    }

    #[test]
    fn good_rules_report_nothing_flags_default_to_case_insensitive() {
        let mut bad = Vec::new();
        let rules = compile_rules(&json!([{ "match": { "regex": "^GIT" }, "state": "git" }, { "match": { "tool": "Read" }, "state": "reading" }]), &mut bad);
        assert!(bad.is_empty());
        assert!(rules[0].re.as_ref().map(|r| r.test("git push")).unwrap_or(false));
        assert!(rules[1].re.is_none());
        assert_eq!(make_classifier(&json!({ "stateRules": [] })).bad_rules().len(), 0);
    }

    #[test]
    fn the_shipped_config_rules_all_compile() {
        let text = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../config.json")).expect("config.json");
        let cfg: Value = serde_json::from_str(&text).expect("config.json parses");
        assert_eq!(make_classifier(&cfg).bad_rules(), &[] as &[Value]);
    }
    // ─────────────────────────────────────────────────────────

    #[test]
    fn details() {
        let c = make_classifier(&json!({ "detailFields": ["file_path", "command"] }));
        assert_eq!(c.classify("mcp__claude_ai_Figma__get_screenshot", &json!({})).detail, "Figma · get_screenshot");
        assert_eq!(c.classify("Grep", &json!({ "pattern": "x", "path": "C:\\a\\b\\c" })).detail, "\"x\" in b/c");
        assert_eq!(c.classify("Agent", &json!({ "description": "d" })).detail, "agent: d");
        assert_eq!(c.classify("Read", &json!({ "file_path": "/a/b/c.txt" })).detail, "b/c.txt");
        assert_eq!(c.classify("Bash", &json!({ "command": "  ls\n  -la " })).detail, "ls -la");
        assert_eq!(clip(&"x".repeat(100), 90), format!("{}…", "x".repeat(89)));
    }
}

// Golden fixtures recorded from the former JavaScript implementation, kept as-is: RegExp construction and matching, the Search
// query, record-facts probes, classify / clip / cut, sigOf / viewOf / previewOf / cleanReply, readonly
// and the hub merge. Each section compares the Rust port with what node computed.
use cdt_logic::classify::{clip, short_path};
use cdt_logic::interpret::{clean_reply, preview_of, sig_of, view_of};
use cdt_logic::js;
use cdt_logic::readonly::{is_read_action, is_read_only_command, split_command};
use cdt_logic::record_facts as f;
use cdt_logic::search_query as q;
use cdt_logic::session_model::{hub_session, session_key};
use cdt_logic::{make_classifier, JsRegex};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::LazyLock;

static FIX: LazyLock<Value> = LazyLock::new(|| {
    let p = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/logic.expected.json");
    js::parse(&std::fs::read_to_string(p).expect("logic.expected.json")).expect("parses")
});

fn canon(v: &Value) -> Value {
    match v {
        Value::Number(n) => json!(n.as_f64()),
        Value::Array(a) => Value::Array(a.iter().map(canon).collect()),
        Value::Object(o) => Value::Object(o.iter().map(|(k, v)| (k.clone(), canon(v))).collect()),
        v => v.clone(),
    }
}
fn same(rust: &Value, js_: &Value, what: &str) {
    assert_eq!(canon(rust), canon(js_), "{what}");
}
fn s(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn opt(v: Option<String>) -> Value {
    v.map(Value::String).unwrap_or(Value::Null)
}

// ───── RegExp ────────────────────────────────────────────────────
fn exec_all(re: &JsRegex, t: &str) -> Vec<Value> {
    let mut out = Vec::new();
    let mut pos = 0;
    while out.len() < 60 && pos <= t.len() {
        let Some(m) = re.exec_at(t, pos) else { break };
        let groups: Vec<Value> = m.groups.iter().map(|g| g.map(|(a, b)| json!(&t[a..b])).unwrap_or(Value::Null)).collect();
        let named = re
            .named(t, &m)
            .map(|n| Value::Object(n.into_iter().map(|(k, v)| (k, v.map(|x| json!(x)).unwrap_or(Value::Null))).collect()))
            .unwrap_or(Value::Null);
        out.push(json!({ "index": js::u16_of_byte(t, m.start), "text": &t[m.start..m.end], "groups": groups, "named": named }));
        pos = if m.end == m.start { m.end + t[m.end..].chars().next().map(|c| c.len_utf8()).unwrap_or(1) } else { m.end };
    }
    out
}

#[test]
fn regex_construction_and_matching() {
    let mut compared = 0;
    for c in FIX["regex"].as_array().unwrap() {
        let (src, flags) = (s(&c["source"]), s(&c["flags"]));
        let built = JsRegex::new(src, flags);
        if let Some(e) = c.get("error") {
            assert_eq!(built.as_ref().err().map(String::as_str), Some(s(e)), "/{src}/{flags} should fail");
            continue;
        }
        let re = built.unwrap_or_else(|e| panic!("/{src}/{flags}: {e}"));
        for run in c["runs"].as_array().unwrap() {
            let input = s(&run["input"]);
            // Without u, JS matches UTF-16 units and can split an astral character (a documented
            // divergence): such runs show U+FFFD in the expected text and are not compared.
            if run["matches"].to_string().contains('\u{FFFD}') {
                continue;
            }
            // Likewise an empty match steps one UTF-16 unit, into the middle of an astral character.
            let astral = input.chars().any(|c| c.len_utf16() == 2);
            if astral && !flags.contains('u') && run["matches"].as_array().unwrap().iter().any(|m| m["text"] == "") {
                continue;
            }
            assert_eq!(re.test(input), run["test"].as_bool().unwrap(), "/{src}/{flags}.test({input:?})");
            same(&Value::Array(exec_all(&re, input)), &run["matches"], &format!("/{src}/{flags} on {input:?}"));
            compared += 1;
        }
    }
    assert!(compared > 1200, "{compared}");
}
// ─────────────────────────────────────────────────────────

// ───── Search query ────────────────────────────────────────────────────
/// JSON drops an undefined named group; Rust writes null (see search_query::find_in_text).
fn drop_null_named(v: &Value) -> Value {
    match v {
        Value::Object(o) => Value::Object(
            o.iter()
                .map(|(k, v)| {
                    if k == "named" {
                        let n: Map<String, Value> = v.as_object().map(|n| n.iter().filter(|(_, x)| !x.is_null()).map(|(a, b)| (a.clone(), b.clone())).collect()).unwrap_or_default();
                        (k.clone(), Value::Object(n))
                    } else {
                        (k.clone(), drop_null_named(v))
                    }
                })
                .collect(),
        ),
        Value::Array(a) => Value::Array(a.iter().map(drop_null_named).collect()),
        v => v.clone(),
    }
}

#[test]
fn search_query_build_find_replace() {
    let texts: Vec<&str> = FIX["texts"].as_array().unwrap().iter().map(s).collect();
    let reps: Vec<&str> = FIX["replacements"].as_array().unwrap().iter().map(s).collect();
    for c in FIX["search"].as_array().unwrap() {
        let o = &c["o"];
        let regex = js::truthy(o.get("regex"));
        match q::build_regex(o) {
            Err(e) => {
                assert_eq!(e.error, s(&c["error"]), "{o}");
                assert_eq!(e.empty, c["empty"].as_bool().unwrap_or(false), "{o} empty");
                assert!(c.get("texts").is_none(), "{o} should compile");
            }
            Ok(re) => {
                assert!(c.get("error").is_none(), "{o} should fail with {}", c["error"]);
                for (t, exp) in texts.iter().zip(c["texts"].as_array().unwrap()) {
                    let found = q::find_in_text(t, &re, 1000);
                    same(&drop_null_named(&found.to_value()), &exp["find"], &format!("{o} find in {t:?}"));
                    same(&drop_null_named(&q::find_in_text(t, &re, 2).to_value()), &exp["few"], &format!("{o} few"));
                    let odd: Vec<i64> = found.matches.iter().enumerate().filter(|(i, _)| i % 2 == 1).map(|(_, m)| m["offset"].as_i64().unwrap()).collect();
                    for (r, pair) in reps.iter().zip(exp["replace"].as_array().unwrap()) {
                        let all = q::replace_text(t, &re, r, regex, None);
                        let some = q::replace_text(t, &re, r, regex, Some(&odd));
                        same(&json!([{ "text": all.text, "count": all.count }, { "text": some.text, "count": some.count }]), pair, &format!("{o} replace {r:?} in {t:?}"));
                    }
                    for (m, previews) in found.matches.iter().zip(exp["preview"].as_array().unwrap()) {
                        let got: Vec<String> = reps.iter().map(|r| q::replacement_for_value(m, r, regex)).collect();
                        same(&json!(got), previews, &format!("{o} replacementFor"));
                    }
                }
            }
        }
    }
}

#[test]
fn search_query_globs() {
    let paths: Vec<&str> = FIX["paths"].as_array().unwrap().iter().map(s).collect();
    for c in FIX["globs"].as_array().unwrap() {
        let g = s(&c["g"]);
        same(&json!(q::split_globs(g)), &c["split"], &format!("split {g:?}"));
        for (key, caseless) in [("ci", true), ("cs", false)] {
            let got = q::glob_matcher(g, caseless).map(|m| json!(paths.iter().map(|p| m.test(p)).collect::<Vec<_>>())).unwrap_or(Value::Null);
            same(&got, &c[key], &format!("glob {g:?} {key}"));
        }
    }
}
// ─────────────────────────────────────────────────────────

// ───── Facts, helpers, readonly ────────────────────────────────────────────────────
#[test]
fn record_fact_probes() {
    for (h, exp) in FIX["heads"].as_array().unwrap().iter().zip(FIX["facts"].as_array().unwrap()) {
        let h = s(h);
        let got = json!({
            "titles": f::titles_in(h, Default::default()).to_value(),
            "cwdFirst": opt(f::cwd_in(h, false, false)),
            "cwdLast": opt(f::cwd_in(h, true, false)),
            "cwdStrict": opt(f::cwd_in(h, true, true)),
            "entry": opt(f::entrypoint_in(h)),
            "first": opt(f::first_prompt_in(h)),
            "head": f::head_prompt_of(h),
        });
        same(&got, exp, &format!("facts of {h:?}"));
    }
    for (t, exp) in FIX["bgInputs"].as_array().unwrap().iter().zip(FIX["bg"].as_array().unwrap()) {
        same(&json!([opt(f::background_id_of(s(t))), opt(f::task_notification_id_of(s(t)))]), exp, &format!("bg {t}"));
    }
}

#[test]
fn clip_cut_short_path() {
    for (t, exp) in FIX["texts2"].as_array().unwrap().iter().zip(FIX["clips"].as_array().unwrap()) {
        let t = s(t);
        same(&json!({ "clip": clip(t, 90), "clip10": clip(t, 10), "cut5": f::cut(t, 5), "path": short_path(t) }), exp, &format!("clip {t:?}"));
    }
}

#[test]
fn tool_call_helpers_and_classify() {
    let text = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../config.json")).expect("config.json");
    let classify = make_classifier(&serde_json::from_str(&text).expect("config"));
    for c in FIX["tools"].as_array().unwrap() {
        let (name, input) = (s(&c["name"]), &c["input"]);
        assert_eq!(sig_of(name, input), s(&c["sig"]), "sig {name}");
        same(&view_of(name, input), &c["view"], &format!("view {name} {input}"));
        assert_eq!(preview_of(name, input), s(&c["preview"]), "preview {name}");
        same(&classify.classify(name, input).to_value(), &c["classify"], &format!("classify {name} {input}"));
        assert_eq!(is_read_action(name, input), c["read"].as_bool().unwrap(), "read {name}");
    }
    for (r, exp) in FIX["replyInputs"].as_array().unwrap().iter().zip(FIX["replies"].as_array().unwrap()) {
        assert_eq!(clean_reply(s(r)), s(exp), "cleanReply {r}");
    }
}

#[test]
fn shell_commands() {
    for (c, exp) in FIX["cmds"].as_array().unwrap().iter().zip(FIX["shell"].as_array().unwrap()) {
        let c = s(c);
        assert_eq!(is_read_only_command(c), exp[0].as_bool().unwrap(), "{c:?}");
        same(&split_command(c).map(|v| json!(v)).unwrap_or(Value::Null), &exp[1], &format!("split {c:?}"));
    }
}
// ─────────────────────────────────────────────────────────

// ───── Hub merge ────────────────────────────────────────────────────
#[test]
fn hub_session_steps() {
    let mut hub: HashMap<String, Value> = HashMap::new();
    for step in FIX["hubSteps"].as_array().unwrap() {
        let ev = &step["ev"];
        let k = session_key(ev);
        assert_eq!(k, s(&step["key"]));
        let next = hub_session(hub.get(&k), ev);
        same(&next, &step["after"], &format!("hub after {ev}"));
        hub.insert(k, next);
    }
}
// ─────────────────────────────────────────────────────────

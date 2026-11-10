// Golden fixtures from the real JS (fixtures-gen/transcripts.js): synthetic transcripts in the record
// shapes Claude Code writes, run through main/interpret.js and main/transcript.js with the shipped
// config.json classifier. The Rust port must give the same changes, session state and pane view.
use cdt_logic::interpret::{interpret, new_session_state};
use cdt_logic::js;
use cdt_logic::transcript::{feed, new_transcript, view, Tools, Transcript};
use cdt_logic::{make_classifier, Classifier};
use serde_json::{json, Value};
use std::path::PathBuf;

fn dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures").join("transcripts")
}

fn classifier() -> Classifier {
    let text = std::fs::read_to_string(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../config.json")).expect("config.json");
    make_classifier(&serde_json::from_str(&text).expect("config parses"))
}

/// Numbers compared by value (JS has one number type; serde keeps 1.0 and 1 apart).
pub fn canon(v: &Value) -> Value {
    match v {
        Value::Number(n) => json!(n.as_f64()),
        Value::Array(a) => Value::Array(a.iter().map(canon).collect()),
        Value::Object(o) => Value::Object(o.iter().map(|(k, v)| (k.clone(), canon(v))).collect()),
        v => v.clone(),
    }
}

fn first_diff(a: &Value, b: &Value, at: &str) -> Option<String> {
    match (a, b) {
        (Value::Object(x), Value::Object(y)) => {
            for k in x.keys().chain(y.keys()) {
                if let Some(d) = first_diff(x.get(k).unwrap_or(&Value::Null), y.get(k).unwrap_or(&Value::Null), &format!("{at}.{k}")) {
                    return Some(d);
                }
                if x.contains_key(k) != y.contains_key(k) {
                    return Some(format!("{at}.{k}: present in only one"));
                }
            }
            None
        }
        (Value::Array(x), Value::Array(y)) => {
            for (i, (p, q)) in x.iter().zip(y.iter()).enumerate() {
                if let Some(d) = first_diff(p, q, &format!("{at}[{i}]")) {
                    return Some(d);
                }
            }
            (x.len() != y.len()).then(|| format!("{at}: length {} vs {}", x.len(), y.len()))
        }
        (x, y) => (x != y).then(|| format!("{at}: rust {x} vs js {y}")),
    }
}

fn assert_same(rust: &Value, js_: &Value, what: &str) {
    let (r, j) = (canon(rust), canon(js_));
    if r != j {
        panic!("{what} differs: {}", first_diff(&r, &j, "").unwrap_or_default());
    }
}

fn run_case(name: &str) {
    let classify = classifier();
    let expected = js::parse(&std::fs::read_to_string(dir().join(format!("{name}.expected.json"))).expect("expected")).expect("expected parses");
    let files: Vec<(String, String, Option<String>)> = expected["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| (f["file"].as_str().unwrap().to_string(), f["agentId"].as_str().unwrap().to_string(), f["toolUseId"].as_str().map(String::from)))
        .collect();
    let texts: Vec<Vec<u8>> = files.iter().map(|(f, _, _)| std::fs::read(dir().join(name).join(f)).expect("jsonl")).collect();

    // interpret: one session state, every file's records in order.
    let mut sess = new_session_state();
    let mut changes = Vec::new();
    for ((file, agent, _), bytes) in files.iter().zip(&texts) {
        for line in String::from_utf8_lossy(bytes).split('\n') {
            if js::trim(line).is_empty() {
                continue;
            }
            let Some(o) = js::parse(line) else { continue };
            changes.push(json!({ "file": file, "out": interpret(&mut sess, agent, &o, &classify) }));
        }
    }
    assert_same(&Value::Array(changes), &expected["changes"], &format!("{name} changes"));
    let state = json!({
        "owner": sess.owner.iter().map(|(k, v)| json!([k, v])).collect::<Vec<_>>(),
        "spawns": sess.spawns.iter().map(|(k, v)| json!([k, v])).collect::<Vec<_>>(),
        "tools": sess.tools.iter().map(|(k, v)| json!([k, v])).collect::<Vec<_>>(),
        "bg": sess.bg.keys().collect::<Vec<_>>(),
    });
    assert_same(&state, &expected["state"], &format!("{name} state"));

    // transcript: the same uneven chunk schedule as the generator.
    let mut tools = Tools::default();
    let ts: Vec<Transcript> = texts
        .iter()
        .map(|bytes| {
            let mut t = new_transcript();
            let (mut i, mut k) = (0usize, 1usize);
            while i < bytes.len() {
                feed(&mut t, &bytes[i..(i + k).min(bytes.len())], &mut tools, &classify);
                i += k;
                k = (k * 7) % 61 + 1;
            }
            t
        })
        .collect();
    let subs: Vec<(Option<String>, &Transcript)> = files.iter().zip(&ts).skip(1).map(|((_, _, id), t)| (id.clone(), t)).collect();
    let plans = expected["plans"].clone();
    let read_plan = |p: &str| plans.get(p).and_then(|v| v.as_str()).map(String::from);
    assert_same(&view(&ts[0], &subs, &tools, &read_plan, 400), &expected["view"], &format!("{name} view"));
    assert_same(&view(&ts[0], &subs, &tools, &read_plan, 3), &expected["viewSmall"], &format!("{name} view limit 3"));
    let rest: Vec<u8> = ts[0].rest.clone();
    assert_eq!(base64_of(&rest), expected["rest"].as_str().unwrap(), "{name} rest");
}

fn base64_of(b: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for c in b.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            if i <= c.len() {
                out.push(T[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

#[test]
fn basic() {
    run_case("basic");
}
#[test]
fn agents() {
    run_case("agents");
}
#[test]
fn plans() {
    run_case("plans");
}
#[test]
fn odd() {
    run_case("odd");
}

/// Real transcripts, compared locally only: see fixtures-gen/real.js.
#[test]
#[ignore]
fn real_transcripts() {
    let Ok(dir) = std::env::var("CDT_REAL_DIR") else { return };
    let dir = PathBuf::from(dir);
    let classify = classifier();
    let list = js::parse(&std::fs::read_to_string(dir.join("list.json")).expect("list")).expect("list parses");
    for (i, file) in list.as_array().unwrap().iter().enumerate() {
        let exp = js::parse(&std::fs::read_to_string(dir.join(format!("{i}.json"))).expect("case")).expect("case parses");
        let bytes = std::fs::read(file.as_str().unwrap()).expect("transcript");
        let mut sess = new_session_state();
        let mut changes = Vec::new();
        for line in String::from_utf8_lossy(&bytes).split('\n') {
            if js::trim(line).is_empty() {
                continue;
            }
            let Some(o) = js::parse(line) else { continue };
            changes.push(Value::Array(interpret(&mut sess, "main", &o, &classify)));
        }
        assert_same(&Value::Array(changes), &exp["changes"], &format!("{file} changes"));
        let mut tools = Tools::default();
        let mut t = new_transcript();
        feed(&mut t, &bytes, &mut tools, &classify);
        assert_same(&view(&t, &[], &tools, &|_| None, 100000), &exp["view"], &format!("{file} view"));
        eprintln!("ok {file}");
    }
}

//! Test aid that stands in for codex.exe (never shipped with the app).
//!
//! `--version` prints CDT_FAKE_VERSION (default "codex-cli 0.170.0"), so the version gate can be tested
//! end to end.
//!
//! CDT_FAKE_MODE=record: runs the real CLI (CDT_FAKE_REAL) with the same arguments and tees every stdio
//! line into the fixture (CDT_FAKE_FIXTURE), one JSON object per line: a header `{"argv":[…],"cwd":…}`,
//! then `{"in":<line>}` for what the client wrote and `{"out":<line>}` for what app-server printed.
//!
//! CDT_FAKE_MODE=replay: plays a fixture back. An `in` entry reads one stdin line and checks its kind:
//! the method for a request or notification, "response" for an answer to a server request. A mismatch
//! prints to stderr and exits 3. An `out` entry is printed; a response to a client request gets the id the
//! client used this time (recorded id → this run's id). Server request ids are printed as recorded, and
//! the client echoes them back. CDT_FAKE_ARGS_OUT gets one header line per run and CDT_FAKE_IN_OUT every
//! line the client wrote (both appended). After the fixture the process waits for stdin to close, like
//! app-server.
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Instant;

fn header() -> Value {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let cwd = std::env::current_dir().map(|p| p.display().to_string()).unwrap_or_default();
    let mut env = Map::new();
    if let Ok(v) = std::env::var("CLAUDE_DEV_TOOL") {
        env.insert("CLAUDE_DEV_TOOL".into(), Value::String(v));
    }
    json!({ "argv": argv, "env": env, "cwd": cwd })
}

fn main() {
    if std::env::args().any(|a| a == "--version") {
        println!("{}", std::env::var("CDT_FAKE_VERSION").unwrap_or_else(|_| "codex-cli 0.170.0".into()));
        return;
    }
    let mode = std::env::var("CDT_FAKE_MODE").unwrap_or_default();
    let code = match mode.as_str() {
        "record" => record(),
        "replay" => replay(),
        _ => {
            eprintln!("cdt-fake-codex: set CDT_FAKE_MODE to record or replay");
            2
        }
    };
    std::process::exit(code);
}

// ───── Record ────────────────────────────────────────────────────
fn record() -> i32 {
    let (Ok(real), Ok(fixture)) = (std::env::var("CDT_FAKE_REAL"), std::env::var("CDT_FAKE_FIXTURE")) else {
        eprintln!("cdt-fake-codex: record needs CDT_FAKE_REAL and CDT_FAKE_FIXTURE");
        return 2;
    };
    let Ok(file) = std::fs::File::create(&fixture) else {
        eprintln!("cdt-fake-codex: cannot write {fixture}");
        return 2;
    };
    let log = Arc::new(Mutex::new(std::io::BufWriter::new(file)));
    let started = Instant::now();
    let put = {
        let log = log.clone();
        move |dir: &str, line: &str| {
            let v: Value = serde_json::from_str(line).unwrap_or_else(|_| Value::String(line.to_string()));
            let mut o = Map::new();
            o.insert(dir.to_string(), v);
            o.insert("ms".into(), json!(started.elapsed().as_millis() as u64));
            if let Ok(mut f) = log.lock() {
                let _ = writeln!(f, "{}", Value::Object(o));
                let _ = f.flush();
            }
        }
    };
    if let Ok(mut f) = log.lock() {
        let _ = writeln!(f, "{}", header());
    }
    let mut child = match Command::new(&real).args(std::env::args().skip(1)).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit()).spawn() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("cdt-fake-codex: cannot start {real}: {e}");
            return 2;
        }
    };
    let (Some(mut cin), Some(cout)) = (child.stdin.take(), child.stdout.take()) else { return 2 };
    let put_in = put.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(std::io::stdin()).lines() {
            let Ok(line) = line else { break };
            if !line.trim().is_empty() {
                put_in("in", &line);
            }
            if writeln!(cin, "{line}").and_then(|_| cin.flush()).is_err() {
                break;
            }
        }
        drop(cin);
    });
    let mut out = std::io::stdout();
    for line in BufReader::new(cout).lines() {
        let Ok(line) = line else { break };
        if !line.trim().is_empty() {
            put("out", &line);
        }
        if writeln!(out, "{line}").and_then(|_| out.flush()).is_err() {
            break;
        }
    }
    child.wait().ok().and_then(|s| s.code()).unwrap_or(1)
}
// ─────────────────────────────────────────────────────────

// ───── Replay ────────────────────────────────────────────────────
/// The method of a request or notification; "response" for an answer.
fn kind(v: &Value) -> String {
    v.get("method").and_then(Value::as_str).map(String::from).unwrap_or_else(|| "response".into())
}

fn id_key(v: &Value) -> String {
    v.to_string()
}

fn replay() -> i32 {
    let Ok(fixture) = std::env::var("CDT_FAKE_FIXTURE") else {
        eprintln!("cdt-fake-codex: replay needs CDT_FAKE_FIXTURE");
        return 2;
    };
    if let Ok(p) = std::env::var("CDT_FAKE_ARGS_OUT") {
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(p) {
            let _ = writeln!(f, "{}", header());
        }
    }
    let Ok(text) = std::fs::read_to_string(&fixture) else {
        eprintln!("cdt-fake-codex: cannot read {fixture}");
        return 2;
    };
    let mut stdin = BufReader::new(std::io::stdin()).lines();
    let mut out = std::io::stdout();
    let mut ids: HashMap<String, Value> = HashMap::new(); // recorded client request id -> this run's
    let mut seen = std::env::var("CDT_FAKE_IN_OUT").ok().and_then(|p| std::fs::OpenOptions::new().create(true).append(true).open(p).ok());
    for line in text.lines().skip(1) {
        let Ok(entry) = serde_json::from_str::<Value>(line) else { continue };
        if let Some(want) = entry.get("in") {
            let got = loop {
                match stdin.next() {
                    Some(Ok(l)) if l.trim().is_empty() => continue,
                    Some(Ok(l)) => break l,
                    _ => return 0, // the client closed stdin early: end like app-server
                }
            };
            if let Some(f) = seen.as_mut() {
                let _ = writeln!(f, "{got}");
                let _ = f.flush();
            }
            let Ok(got) = serde_json::from_str::<Value>(&got) else {
                eprintln!("cdt-fake-codex: not JSON: {got}");
                return 3;
            };
            if kind(&got) != kind(want) {
                eprintln!("cdt-fake-codex: expected {} but got {}", kind(want), kind(&got));
                return 3;
            }
            if want.get("method").is_some() {
                if let (Some(a), Some(b)) = (want.get("id"), got.get("id")) {
                    ids.insert(id_key(a), b.clone());
                }
            }
        } else if let Some(o) = entry.get("out") {
            let mut o = o.clone();
            if o.get("method").is_none() {
                if let Some(id) = o.get("id").and_then(|i| ids.get(&id_key(i))).cloned() {
                    o["id"] = id;
                }
            }
            if writeln!(out, "{o}").and_then(|_| out.flush()).is_err() {
                return 0;
            }
        }
    }
    for l in stdin {
        let Ok(l) = l else { break };
        if let Some(f) = seen.as_mut() {
            if !l.trim().is_empty() {
                let _ = writeln!(f, "{l}");
                let _ = f.flush();
            }
        }
    }
    0
}
// ─────────────────────────────────────────────────────────

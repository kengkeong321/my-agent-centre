//! Test aid that stands in for claude.exe (never shipped with the app).
//!
//! CDT_FAKE_MODE=record: runs the real CLI (CDT_FAKE_REAL) with the same arguments and tees every stdio
//! line into the fixture (CDT_FAKE_FIXTURE), one JSON object per line: a header
//! `{"argv":[…],"env":{…},"cwd":…}`, then `{"in":<line>}` for what the client wrote and `{"out":<line>}`
//! for what the CLI printed.
//!
//! CDT_FAKE_MODE=replay: plays a fixture back. An `out` entry is printed, with the request_id of a
//! control_response swapped for the id the client used for that request this time; an `in` entry reads
//! one stdin line and checks that its type (and control subtype) is the recorded one. A mismatch prints
//! to stderr and exits 3. CDT_FAKE_ARGS_OUT, when set, gets one header line per run (argv, env, cwd)
//! so a test can check the spawn, and CDT_FAKE_IN_OUT every line the client wrote (both appended, so several runs can share them). After the fixture the process waits for stdin to close, like the CLI.
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Instant;

/// Environment variables worth keeping in a fixture header (never the whole environment).
const ENV_KEYS: &[&str] = &[
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_DEV_TOOL",
    "CLAUDECODE",
    "CLAUDE_AGENT_SDK_VERSION",
    "CLAUDE_CODE_SDK_READS_SESSION_STATE",
    "NoDefaultCurrentDirectoryInExePath",
    "NODE_OPTIONS",
    "DEBUG",
];

fn header() -> Value {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let mut env = Map::new();
    for k in ENV_KEYS {
        if let Ok(v) = std::env::var(k) {
            env.insert((*k).to_string(), Value::String(v));
        }
    }
    let cwd = std::env::current_dir().map(|p| p.display().to_string()).unwrap_or_default();
    json!({ "argv": argv, "env": env, "cwd": cwd })
}

fn main() {
    let mode = std::env::var("CDT_FAKE_MODE").unwrap_or_default();
    let code = match mode.as_str() {
        "record" => record(),
        "replay" => replay(),
        _ => {
            eprintln!("cdt-fake-claude: set CDT_FAKE_MODE to record or replay");
            2
        }
    };
    std::process::exit(code);
}

// ───── Record ────────────────────────────────────────────────────
fn record() -> i32 {
    let (Ok(real), Ok(fixture)) = (std::env::var("CDT_FAKE_REAL"), std::env::var("CDT_FAKE_FIXTURE")) else {
        eprintln!("cdt-fake-claude: record needs CDT_FAKE_REAL and CDT_FAKE_FIXTURE");
        return 2;
    };
    let Ok(file) = std::fs::File::create(&fixture) else {
        eprintln!("cdt-fake-claude: cannot write {fixture}");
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
    let mut child = match Command::new(&real)
        .args(std::env::args().skip(1))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            eprintln!("cdt-fake-claude: cannot start {real}: {e}");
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
        // stdin closed: close the CLI's too, so it ends as it would under the SDK.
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
fn kind(v: &Value) -> String {
    let ty = v["type"].as_str().unwrap_or("");
    match ty {
        "control_request" => format!("control_request/{}", v["request"]["subtype"].as_str().unwrap_or("")),
        "control_response" => format!("control_response/{}", v["response"]["subtype"].as_str().unwrap_or("")),
        _ => ty.to_string(),
    }
}

fn replay() -> i32 {
    let Ok(fixture) = std::env::var("CDT_FAKE_FIXTURE") else {
        eprintln!("cdt-fake-claude: replay needs CDT_FAKE_FIXTURE");
        return 2;
    };
    if let Ok(p) = std::env::var("CDT_FAKE_ARGS_OUT") {
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(p) {
            let _ = writeln!(f, "{}", header());
        }
    }
    let Ok(text) = std::fs::read_to_string(&fixture) else {
        eprintln!("cdt-fake-claude: cannot read {fixture}");
        return 2;
    };
    let mut stdin = BufReader::new(std::io::stdin()).lines();
    let mut out = std::io::stdout();
    let mut ids: HashMap<String, String> = HashMap::new(); // recorded request_id -> this run's
    let mut seen = std::env::var("CDT_FAKE_IN_OUT").ok().and_then(|p| std::fs::OpenOptions::new().create(true).append(true).open(p).ok());
    for line in text.lines().skip(1) {
        let Ok(entry) = serde_json::from_str::<Value>(line) else { continue };
        if let Some(want) = entry.get("in") {
            let got = loop {
                match stdin.next() {
                    Some(Ok(l)) if l.trim().is_empty() => continue,
                    Some(Ok(l)) => break l,
                    _ => return 0, // the client closed stdin early: end like the CLI
                }
            };
            if let Some(f) = seen.as_mut() {
                let _ = writeln!(f, "{got}");
                let _ = f.flush();
            }
            let Ok(got) = serde_json::from_str::<Value>(&got) else {
                eprintln!("cdt-fake-claude: not JSON: {got}");
                return 3;
            };
            if kind(&got) != kind(want) {
                eprintln!("cdt-fake-claude: expected {} but got {}", kind(want), kind(&got));
                return 3;
            }
            if let (Some(a), Some(b)) = (want["request_id"].as_str(), got["request_id"].as_str()) {
                ids.insert(a.to_string(), b.to_string());
            }
        } else if let Some(o) = entry.get("out") {
            let mut o = o.clone();
            if o["type"] == "control_response" {
                if let Some(id) = o["response"]["request_id"].as_str().and_then(|r| ids.get(r)).cloned() {
                    o["response"]["request_id"] = Value::String(id);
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

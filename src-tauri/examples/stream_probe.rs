// Step 0 go/no-go probe: can Rust drive claude.exe over the Agent SDK's stream-json control protocol
// without the SDK? It does what main/claude.js does through query():
//   1. spawn claude.exe with the SDK's flags (--input-format/--output-format stream-json,
//      --permission-prompt-tool stdio so permission prompts come back as control requests);
//   2. send control_request `initialize` and wait for its control_response;
//   3. send one user turn that needs the Bash tool;
//   4. answer the `can_use_tool` control request with allow (the canUseTool callback);
//   5. stream messages until `result`.
//
// Run: cargo run --example stream_probe -- <path to claude.exe> [model]
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

fn main() {
    let mut a = std::env::args().skip(1);
    let exe = a.next().expect("usage: stream_probe <claude.exe> [model]");
    let model = a.next().unwrap_or_else(|| "haiku".into());
    let cwd = std::env::temp_dir().join("cdt-stream-probe");
    std::fs::create_dir_all(&cwd).unwrap();

    let mut child = Command::new(&exe)
        .args(["--output-format", "stream-json", "--verbose", "--input-format", "stream-json"])
        .args(["--permission-prompt-tool", "stdio", "--permission-mode", "default", "--model", &model])
        .args(["--setting-sources", "user,project,local"])
        .current_dir(&cwd)
        .env("CLAUDE_CODE_ENTRYPOINT", "sdk-ts")
        .env("CLAUDE_DEV_TOOL", "1")
        .env_remove("CLAUDECODE")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn claude.exe");
    let mut stdin = child.stdin.take().unwrap();
    let stdout = BufReader::new(child.stdout.take().unwrap());
    let mut send = move |v: Value| {
        let line = serde_json::to_string(&v).unwrap();
        writeln!(stdin, "{line}").unwrap();
        stdin.flush().unwrap();
    };

    send(json!({"type": "control_request", "request_id": "init-1", "request": {"subtype": "initialize", "hooks": null}}));

    let started = Instant::now();
    let mut sent_turn = false;
    let mut asked = 0;
    let mut ok = false;
    for line in stdout.lines() {
        if started.elapsed() > Duration::from_secs(180) {
            eprintln!("TIMEOUT");
            break;
        }
        let Ok(line) = line else { break };
        let Ok(m) = serde_json::from_str::<Value>(&line) else {
            eprintln!("non-JSON line: {line}");
            continue;
        };
        let ty = m["type"].as_str().unwrap_or("");
        match ty {
            "control_response" => {
                let r = &m["response"];
                println!("control_response {} {}", r["request_id"], r["subtype"]);
                if r["request_id"] == "init-1" {
                    let resp = &r["response"];
                    println!(
                        "  initialize: {} commands, {} models, {} agents",
                        resp["commands"].as_array().map_or(0, |a| a.len()),
                        resp["models"].as_array().map_or(0, |a| a.len()),
                        resp["agents"].as_array().map_or(0, |a| a.len()),
                    );
                    if !sent_turn {
                        sent_turn = true;
                        send(json!({
                            "type": "user",
                            "session_id": "",
                            "parent_tool_use_id": null,
                            "message": {"role": "user", "content": "Use the Write tool to create the file probe.txt containing cdt-probe-ok. Then reply with only: cdt-probe-ok"}
                        }));
                    }
                }
            }
            "control_request" => {
                let req = &m["request"];
                println!("control_request {} {}", req["subtype"], req["tool_name"]);
                if req["subtype"] == "can_use_tool" {
                    asked += 1;
                    send(json!({
                        "type": "control_response",
                        "response": {
                            "subtype": "success",
                            "request_id": m["request_id"],
                            "response": {"behavior": "allow", "updatedInput": req["input"]}
                        }
                    }));
                } else {
                    send(json!({"type": "control_response", "response": {"subtype": "error", "request_id": m["request_id"], "error": "unsupported in probe"}}));
                }
            }
            "system" => println!("system {} model={} version={}", m["subtype"], m["model"], m["claude_code_version"]),
            "assistant" => {
                for c in m["message"]["content"].as_array().into_iter().flatten() {
                    match c["type"].as_str() {
                        Some("text") => println!("assistant text: {}", c["text"]),
                        Some("tool_use") => println!("assistant tool_use: {} {}", c["name"], c["input"]),
                        _ => {}
                    }
                }
            }
            "result" => {
                println!("result {} is_error={} -> {}", m["subtype"], m["is_error"], m["result"]);
                ok = m["is_error"] == false && m["result"].as_str().unwrap_or("").contains("cdt-probe-ok") && asked > 0;
                break;
            }
            other => println!("{other}"),
        }
    }
    let _ = child.kill();
    println!("PROBE {} (can_use_tool answered {asked}x)", if ok { "PASS" } else { "FAIL" });
    std::process::exit(if ok { 0 } else { 1 });
}

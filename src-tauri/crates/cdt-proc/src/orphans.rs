//! Port of main/orphans.js. Claude processes left behind by a crashed or killed app. A clean quit closes
//! every chat (before-quit), but a crash, a Task Manager kill or a power cut skips that, and the chats'
//! claude.exe keep running with their MCP servers and database connections. Each start records this
//! app's pid and start time; the next start finds claude.exe processes whose parent was that pid, started
//! after it, and stops them (with their child processes). Windows only; elsewhere nothing is recorded or
//! stopped.
//!
//! The record (userData/app-process.json) is shared with the Electron build: same name, same shape.
use crate::js;
use crate::mcp_live::run_ps;
use regex::Regex;
use serde_json::{json, Value};
use std::path::Path;
use std::sync::OnceLock;

pub const FILE: &str = "app-process.json";
/// A child's creation time may read a little before the recorded start.
const CLOCK_SLACK_MS: f64 = 2000.0;
const PS_MAX_BUFFER: usize = 4 * 1024 * 1024;

/// The pids to stop. prev = the record of the previous run, report = { parentAlive, procs: [{ pid,
/// created, cmd }] } for claude.exe whose parent pid is prev.pid. A parent that is still alive (the pid
/// was reused by another program) stops nothing. Only SDK chat processes (stream-json input) started
/// after the previous run started are taken. Pure, so the tests can call it.
pub fn pick_orphans(prev: Option<&Value>, report: Option<&Value>, self_pid: i64) -> Vec<i64> {
    static SDK: OnceLock<Regex> = OnceLock::new();
    let sdk = SDK.get_or_init(|| Regex::new(r"--input-format[ =]stream-json").unwrap_or_else(|_| Regex::new("$^").expect("empty regex")));
    let Some(prev) = prev.filter(|p| js::truthy(Some(p))) else { return Vec::new() };
    let Some(report) = report.filter(|r| js::truthy(Some(r))) else { return Vec::new() };
    if !js::is_integer(prev.get("pid")) || prev["pid"].as_f64() == Some(self_pid as f64) || js::truthy(report.get("parentAlive")) {
        return Vec::new();
    }
    let since = js::number(prev.get("startedAt"));
    let since = if since.is_nan() { 0.0 } else { since };
    let Some(Value::Array(procs)) = report.get("procs") else { return Vec::new() };
    procs
        .iter()
        .filter(|p| js::truthy(Some(p)) && js::is_integer(p.get("pid")) && p["pid"].as_f64() != Some(self_pid as f64))
        .filter(|p| js::number(p.get("created")) >= since - CLOCK_SLACK_MS)
        .filter(|p| sdk.is_match(&js::string_or_empty(p.get("cmd"))))
        .filter_map(|p| p["pid"].as_f64().map(|f| f as i64))
        .collect()
}

fn read_record(file: &Path) -> Option<Value> {
    serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()
}

/// claude.exe children of `pid`, and whether `pid` itself is still running. pid is an integer (checked).
pub async fn report(pid: i64) -> Result<Value, String> {
    let ps = [
        format!("$p = @(Get-CimInstance Win32_Process -Filter \"Name='claude.exe' AND ParentProcessId={pid}\" | ForEach-Object {{"),
        "  [pscustomobject]@{ pid = [int]$_.ProcessId; created = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds(); cmd = $_.CommandLine } });".to_string(),
        format!("$alive = [bool](Get-Process -Id {pid} -ErrorAction SilentlyContinue);"),
        "[pscustomobject]@{ parentAlive = $alive; procs = $p } | ConvertTo-Json -Depth 3 -Compress".to_string(),
    ]
    .join("\n");
    let out = run_ps(&ps, PS_MAX_BUFFER).await?;
    let t = out.trim();
    let r: Value = serde_json::from_str(if t.is_empty() { "{}" } else { t }).map_err(|e| e.to_string())?;
    let procs = match r.get("procs") {
        Some(Value::Array(a)) => a.clone(),
        Some(v) if js::truthy(Some(v)) => vec![v.clone()],
        _ => Vec::new(),
    };
    Ok(json!({ "parentAlive": js::truthy(r.get("parentAlive")), "procs": procs }))
}

async fn kill(pid: i64) -> bool {
    cdt_core::proc::command("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).output().await.is_ok_and(|o| o.status.success())
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Records this run, then stops what the previous run left. Resolves to the pids that were stopped.
/// `log` gets each line console.error printed.
pub async fn sweep(user_dir: &Path, log: &(dyn Fn(&str) + Send + Sync)) -> Result<Vec<i64>, String> {
    if !cfg!(windows) {
        return Ok(Vec::new());
    }
    let self_pid = std::process::id() as i64;
    let file = user_dir.join(FILE);
    let prev = read_record(&file);
    let record = json!({ "pid": self_pid, "startedAt": now_ms() }).to_string();
    if let Err(e) = std::fs::create_dir_all(user_dir).and_then(|_| std::fs::write(&file, record)) {
        log(&format!("orphans: could not record this run: {e}"));
    }
    let Some(prev) = prev.filter(|p| js::is_integer(p.get("pid")) && p["pid"].as_f64() != Some(self_pid as f64)) else {
        return Ok(Vec::new());
    };
    let prev_pid = prev["pid"].as_f64().unwrap_or(0.0) as i64;
    let r = report(prev_pid).await?;
    let pids = pick_orphans(Some(&prev), Some(&r), self_pid);
    let mut stopped = Vec::new();
    for pid in pids {
        if kill(pid).await {
            stopped.push(pid);
        }
    }
    if !stopped.is_empty() {
        let list = stopped.iter().map(|p| p.to_string()).collect::<Vec<_>>().join(", ");
        log(&format!("orphans: stopped {} Claude process(es) left by the previous run: {list}", stopped.len()));
    }
    Ok(stopped)
}

#[cfg(test)]
mod tests {
    use super::*;

    const CMD: &str = "C:\\x\\claude.exe --output-format stream-json --verbose --input-format stream-json";

    #[test]
    fn takes_sdk_chat_processes_of_a_dead_previous_run() {
        let prev = json!({ "pid": 100, "startedAt": 1_000_000 });
        let r = json!({ "parentAlive": false, "procs": [
            { "pid": 1, "created": 1_005_000, "cmd": CMD },
            { "pid": 2, "created": 900_000, "cmd": CMD },
            { "pid": 3, "created": 1_005_000, "cmd": "C:\\x\\claude.exe" },
        ] });
        assert_eq!(pick_orphans(Some(&prev), Some(&r), 999), vec![1]);
    }

    #[test]
    fn stops_nothing_when_the_parent_is_alive_or_is_this_run() {
        let r = json!({ "parentAlive": true, "procs": [{ "pid": 1, "created": 5000, "cmd": CMD }] });
        assert!(pick_orphans(Some(&json!({ "pid": 100, "startedAt": 1000 })), Some(&r), 999).is_empty());
        let dead = json!({ "parentAlive": false, "procs": [{ "pid": 1, "created": 5000, "cmd": CMD }] });
        assert!(pick_orphans(Some(&json!({ "pid": 999, "startedAt": 1000 })), Some(&dead), 999).is_empty());
        assert!(pick_orphans(None, Some(&r), 999).is_empty());
    }

    #[tokio::test]
    async fn sweep_records_this_run_and_reads_the_previous_one() {
        let dir = tempfile::tempdir().unwrap();
        let lines = std::sync::Mutex::new(Vec::<String>::new());
        let log = |s: &str| lines.lock().unwrap().push(s.to_string());
        // No record yet: nothing to stop, this run recorded.
        assert_eq!(sweep(dir.path(), &log).await.unwrap(), Vec::<i64>::new());
        let rec: Value = serde_json::from_str(&std::fs::read_to_string(dir.path().join(FILE)).unwrap()).unwrap();
        assert_eq!(rec["pid"], std::process::id());
        assert!(rec["startedAt"].as_i64().unwrap() > 0);
        // A previous run whose pid is gone (u32::MAX - 7 is never a live pid): the real query runs.
        std::fs::write(dir.path().join(FILE), json!({ "pid": i64::from(u32::MAX) - 7, "startedAt": 1 }).to_string()).unwrap();
        assert_eq!(sweep(dir.path(), &log).await.unwrap(), Vec::<i64>::new());
        assert!(lines.lock().unwrap().is_empty());
    }
}

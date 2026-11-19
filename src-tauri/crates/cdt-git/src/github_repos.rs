//! GithubRepos: every repository a GitHub account can reach, for the GitHub
//! window's repository menu (grouped by owner the way GitHub Desktop shows them), and which of them are
//! cloned on this PC (local_map); the open repository's pull requests (pulls) and a commit's CI checks
//! (checks), cached and asked at most four at a time; and Publish repository (publish, orgs), which creates
//! the repository on GitHub and hands the git half to git.rs. There is no sign-in of its own: the token
//! comes from Git Credential Manager, which already holds it for git push / pull. The token stays in this
//! process; the page only ever sees repository names and URLs.
use crate::fetch::{self, with_timeout, Fetch, FetchError, Request, Response};
use crate::git::{sanitized_repo_name, web_url, Git, Progress, RunOpts};
use crate::js::{self, field, str_or, string, truthy, truthy_opt, NULL};
use crate::npath;
use cdt_core::CallResult;
use futures_util::future::{join_all, BoxFuture, FutureExt, Shared};
use regex::Regex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

const API: &str = "https://api.github.com";
const TIMEOUT_MS: u64 = 15 * 1000;
const CACHE_MS: u64 = 5 * 60 * 1000;
const MAX_PAGES: usize = 30; // 3000 repositories

macro_rules! re {
    ($name:ident, $pat:expr) => {
        static $name: LazyLock<Regex> = LazyLock::new(|| Regex::new($pat).expect("static regex"));
    };
}

re!(NEXT_RE, r#"<([^>]+)>\s*;\s*rel="next""#);
/// The next page's URL in a GitHub Link header, else None.
pub fn next_link(header: Option<&str>) -> Option<String> {
    for part in header.unwrap_or("").split(',') {
        if let Some(m) = NEXT_RE.captures(part) {
            return Some(m[1].to_string());
        }
    }
    None
}

/// API repositories -> [{ owner, repos }], other owners A-Z first and the signed-in account's own last,
/// as GitHub Desktop lists them. Repositories A-Z inside each owner.
pub fn group_repos(list: &Value, login: &str) -> Value {
    let mut by: Vec<(String, Vec<Value>)> = Vec::new();
    for r in js::array(Some(list)) {
        if !truthy(r) || !truthy_opt(r.get("owner")) || !truthy_opt(r.get("name")) {
            continue;
        }
        let owner = js::string_opt(r["owner"].get("login"));
        let name = string(&r["name"]);
        let or = |k: &str, d: String| if truthy_opt(r.get(k)) { string(&r[k]) } else { d };
        let repo = json!({
            "name": name,
            "fullName": or("full_name", format!("{owner}/{name}")),
            "private": truthy_opt(r.get("private")),
            "cloneUrl": or("clone_url", format!("https://github.com/{owner}/{name}.git")),
            "htmlUrl": or("html_url", format!("https://github.com/{owner}/{name}")),
        });
        match by.iter_mut().find(|x| x.0 == owner) {
            Some(x) => x.1.push(repo),
            None => by.push((owner, vec![repo])),
        }
    }
    let me = login.to_lowercase();
    let name_of = |v: &Value| v["name"].as_str().unwrap_or("").to_string();
    for (_, repos) in by.iter_mut() {
        repos.sort_by(|a, b| js::locale_cmp_base(&name_of(a), &name_of(b)));
    }
    by.sort_by(|a, b| {
        let (am, bm) = (a.0.to_lowercase() == me, b.0.to_lowercase() == me);
        if am != bm {
            return if am { std::cmp::Ordering::Greater } else { std::cmp::Ordering::Less };
        }
        js::locale_cmp_base(&a.0, &b.0)
    });
    Value::Array(by.into_iter().map(|(owner, repos)| json!({ "owner": owner, "repos": repos })).collect())
}

/// Runs git with stdin and returns stdout ('' on failure). Never prompts: a missing credential fails.
async fn git_out(args: &[&str], input: &str) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut cmd = cdt_core::proc::command("git");
    cmd.args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped()) // GCM chatter; never logged, it can echo the request
        .kill_on_drop(true);
    let Ok(mut child) = cmd.spawn() else { return String::new() };
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let input = input.as_bytes().to_vec();
    let work = async {
        let write = async move {
            if let Some(mut s) = stdin {
                let _ = s.write_all(&input).await; // closed early
            }
        };
        let read = async move {
            let mut out = Vec::new();
            if let Some(mut s) = stdout {
                let _ = s.read_to_end(&mut out).await;
            }
            out
        };
        let drain = async move {
            if let Some(mut s) = stderr {
                let mut sink = Vec::new();
                let _ = s.read_to_end(&mut sink).await;
            }
        };
        let (_, out, _, st) = tokio::join!(write, read, drain, child.wait());
        (out, st)
    };
    match tokio::time::timeout(Duration::from_millis(TIMEOUT_MS), work).await {
        Ok((out, Ok(st))) if st.success() => String::from_utf8_lossy(&out).into_owned(),
        _ => String::new(),
    }
}

/// Git Credential Manager's GitHub accounts, and the one git uses for github.com by default.
pub async fn gcm_accounts() -> Result<(Vec<String>, Option<String>), String> {
    static ACC_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^[a-z0-9-]{1,39}$").expect("static regex"));
    let (list, def) = tokio::join!(git_out(&["credential-manager", "github", "list"], ""), git_out(&["config", "--get", "credential.https://github.com.username"], ""));
    let accounts = list.split('\n').map(str::trim).filter(|l| ACC_RE.is_match(l)).map(str::to_string).collect();
    let def = def.trim();
    Ok((accounts, if def.is_empty() { None } else { Some(def.to_string()) }))
}

/// The token GCM holds for one account, or None.
pub async fn gcm_token(login: String) -> Result<Option<String>, String> {
    static PW_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^password=(.+)$").expect("static regex"));
    let out = git_out(&["credential", "fill"], &format!("protocol=https\nhost=github.com\nusername={login}\n\n")).await;
    Ok(PW_RE.captures(&out).map(|m| m[1].trim().to_string()))
}

/// listAccounts: → (accounts, preferred).
pub type ListAccounts = Arc<dyn Fn() -> BoxFuture<'static, Result<(Vec<String>, Option<String>), String>> + Send + Sync>;
/// getToken(login): → the token or None.
pub type GetToken = Arc<dyn Fn(String) -> BoxFuture<'static, Result<Option<String>, String>> + Send + Sync>;
// ─────────────────────────────────────────────────────────

// ───── Pull requests and checks: GitHub Desktop's shapes ────────────────────────────────────────────────────
/// An open pull request from the REST API → the branch menu's row. fork: the head branch lives in another
/// repository (or its repository is gone), so it is checked out from refs/pull/<n>/head.
pub fn map_pull(p: &Value, full: &str) -> Value {
    let empty = json!({});
    let head = if truthy_opt(p.get("head")) { &p["head"] } else { &empty };
    let head_repo = head.get("repo").filter(|r| truthy(r)).and_then(|r| r.get("full_name")).filter(|f| truthy(f)).map(string);
    let s = |v: Option<&Value>| str_or(v);
    let created = js::date_parse(p.get("created_at"));
    json!({
        "number": js::jnum(js::number(p.get("number"))), "title": s(p.get("title")),
        "author": p.get("user").filter(|u| truthy(u)).and_then(|u| u.get("login")).filter(|l| truthy(l)).map(string).unwrap_or_default(),
        "draft": truthy_opt(p.get("draft")), "created": js::jnum(if created.is_nan() || created == 0.0 { 0.0 } else { created }), "htmlUrl": s(p.get("html_url")),
        "headRef": s(head.get("ref")), "headSha": s(head.get("sha")), "headRepo": head_repo,
        "fork": head_repo.as_ref().map(|h| h.to_lowercase() != full.to_lowercase()).unwrap_or(true),
        "baseRef": p.get("base").filter(|b| truthy(b)).and_then(|b| b.get("ref")).filter(|r| truthy(r)).map(string).unwrap_or_default(),
    })
}

// Desktop's check states (app/src/lib/ci-checks/ci-checks.ts): a completed check is a success (success,
// neutral, skipped), a failure (failure, action required) or incomplete (timed out, stale, cancelled);
// anything still running is pending.
const CHECK_SUCCESS: [&str; 3] = ["success", "neutral", "skipped"];
fn check_adjective(c: &str) -> Option<&'static str> {
    Some(match c {
        "action_required" => "Action required",
        "cancelled" => "Canceled",
        "timed_out" => "Timed out",
        "failure" => "Failed",
        "neutral" => "Neutral",
        "success" => "Successful",
        "skipped" => "Skipped",
        "stale" => "Marked as stale",
        "startup_failure" => "Failed",
        _ => return None,
    })
}
/// A duration as Desktop's short form: 1h 2m, 1m 30s, 45s.
pub fn short_duration(ms: f64) -> String {
    if ms.is_nan() || ms <= 0.0 {
        return String::new();
    }
    let s = (ms / 1000.0 + 0.5).floor() as i64;
    let parts: Vec<String> = [(s / 3600, "h"), ((s % 3600) / 60, "m"), (s % 60, "s")].iter().filter(|(n, _)| *n > 0).map(|(n, u)| format!("{n}{u}")).collect();
    parts.into_iter().take(2).collect::<Vec<_>>().join(" ")
}
/// One check run → { name, state ('success' | 'failure' | 'pending'), conclusion, description, url, app }.
pub fn check_from_run(r: &Value) -> Value {
    let conclusion = r.get("conclusion").filter(|c| truthy(c));
    let done = r.get("status").and_then(Value::as_str) == Some("completed") && conclusion.is_some();
    let c = conclusion.map(string).unwrap_or_default();
    let state = if !done { "pending" } else if CHECK_SUCCESS.contains(&c.as_str()) { "success" } else { "failure" };
    let mut description = "In progress".to_string();
    if done {
        let adj = check_adjective(&c).map(str::to_string).unwrap_or_else(|| c.clone());
        let d = if ["action_required", "skipped", "stale"].contains(&c.as_str()) { String::new() } else { short_duration(js::date_parse(r.get("completed_at")) - js::date_parse(r.get("started_at"))) };
        description = if d.is_empty() { adj } else { format!("{adj} {} {d}", if c == "success" { "in" } else { "after" }) };
    }
    let url = if truthy_opt(r.get("html_url")) { string(&r["html_url"]) } else { str_or(r.get("details_url")) };
    let app = r.get("app").filter(|a| truthy(a)).and_then(|a| a.get("name")).filter(|n| truthy(n)).map(string).unwrap_or_default();
    json!({ "name": str_or(r.get("name")), "state": state, "conclusion": if done { conclusion.cloned().unwrap_or(Value::Null) } else { Value::Null }, "description": description, "url": url, "app": app })
}
/// One GitHub Actions workflow run → the same shape, as GitHub's runs list shows it: name is the run's
/// title (the commit message's first line) and sub is "<workflow> #<run number>".
pub fn check_from_workflow_run(w: &Value) -> Value {
    let mut c = check_from_run(&json!({
        "name": "", "status": w.get("status"), "conclusion": w.get("conclusion"),
        "started_at": w.get("run_started_at"), "completed_at": w.get("updated_at"), "html_url": w.get("html_url"),
    }));
    let commit = w.get("head_commit").and_then(|h| h.get("message")).map(string).unwrap_or_default();
    let title = [str_or(w.get("display_title")), commit.lines().next().unwrap_or("").to_string(), str_or(w.get("name"))].into_iter().map(|s| s.trim().to_string()).find(|s| !s.is_empty()).unwrap_or_default();
    let n = js::number(w.get("run_number"));
    let workflow = str_or(w.get("name"));
    c["name"] = json!(title);
    c["sub"] = json!(if n > 0.0 { format!("{workflow} #{n}") } else { workflow });
    c["app"] = json!("GitHub Actions");
    c
}
/// One legacy commit status (the combined status's statuses) → the same shape.
pub fn check_from_status(s: &Value) -> Value {
    let st = s.get("state").and_then(Value::as_str);
    let state = match st {
        Some("success") => "success",
        Some("pending") => "pending",
        _ => "failure",
    };
    let description = if truthy_opt(s.get("description")) {
        string(&s["description"])
    } else {
        match state {
            "success" => "Successful",
            "pending" => "In progress",
            _ => "Failed",
        }
        .to_string()
    };
    let conclusion = match state {
        "pending" => Value::Null,
        "success" => json!("success"),
        _ => json!("failure"),
    };
    json!({ "name": str_or(s.get("context")), "state": state, "conclusion": conclusion, "description": description, "url": str_or(s.get("target_url")), "app": "" })
}
/// Check runs plus legacy statuses → { state, title, summary, checks } as Desktop's
/// createCombinedCheckFromChecks and its popover title: no checks is state null; one check is its own state;
/// any failure fails; all successful passes; otherwise pending.
pub fn combine_checks(list: &[Value]) -> Value {
    let st = |c: &Value| c["state"].as_str().unwrap_or("").to_string();
    let failed = list.iter().filter(|c| st(c) == "failure").count();
    let passed = list.iter().filter(|c| st(c) == "success").count();
    let pending = list.len() - failed - passed;
    let state = if list.len() == 1 {
        list[0]["state"].clone()
    } else if !list.is_empty() {
        json!(if failed > 0 { "failure" } else if passed == list.len() { "success" } else { "pending" })
    } else {
        Value::Null
    };
    let mut title = "Checks Summary";
    if !list.is_empty() {
        title = if pending > 0 && failed == 0 {
            "Some checks haven't completed yet"
        } else if failed == list.len() {
            "All checks have failed"
        } else if passed == list.len() {
            "All checks have passed"
        } else {
            "Some checks were not successful"
        };
    }
    let mut groups: Vec<(String, usize)> = Vec::new();
    for c in list {
        let adj = match c.get("conclusion").filter(|x| truthy(x)) {
            Some(x) => {
                let s = string(x);
                check_adjective(&s).map(str::to_string).unwrap_or(s)
            }
            None => "In progress".into(),
        }
        .to_lowercase();
        match groups.iter_mut().find(|g| g.0 == adj) {
            Some(g) => g.1 += 1,
            None => groups.push((adj, 1)),
        }
    }
    let parts: Vec<String> = groups.iter().map(|(adj, n)| format!("{n} {adj}")).collect();
    let sentence = if parts.len() > 1 { format!("{} and {}", parts[..parts.len() - 1].join(", "), parts[parts.len() - 1]) } else { parts.first().cloned().unwrap_or_default() };
    let summary = if list.is_empty() { String::new() } else { format!("{sentence} check{}", if list.len() > 1 { "s" } else { "" }) };
    let rank = |c: &Value| match c["state"].as_str() {
        Some("failure") => 0,
        Some("pending") => 1,
        Some("success") => 2,
        _ => 3,
    };
    let mut sorted = list.to_vec();
    sorted.sort_by(|a, b| rank(a).cmp(&rank(b)).then_with(|| js::locale_cmp(a["name"].as_str().unwrap_or(""), b["name"].as_str().unwrap_or(""))));
    json!({ "state": state, "title": title, "summary": summary, "checks": sorted })
}

/// The API's error as one line for the page.
fn fail_text(r: &Response, login: &str) -> String {
    if r.status == 401 {
        let f = if login.is_empty() { String::new() } else { format!(" for {login}") };
        let a = if login.is_empty() { String::new() } else { format!(" as {login}") };
        return format!("GitHub rejected the saved token{f}. Sign in again with git (push or fetch){a}.");
    }
    if r.status == 403 && r.header("x-ratelimit-remaining") == Some("0") {
        return "GitHub rate limit reached. Try again in a few minutes.".into();
    }
    if r.status == 404 {
        return "GitHub did not find this repository with the signed-in account.".into();
    }
    format!("GitHub answered {}.", r.status)
}
re!(FULL_RE, r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$");
re!(HANDLE_RE, r"(?i)^[a-z0-9](?:[a-z0-9-]{0,38})$");
const PULLS_MS: u64 = 60 * 1000; // as Desktop: the API's own max-age
const CHECKS_PENDING_MS: u64 = 60 * 1000;
const CHECKS_DONE_MS: u64 = 5 * 60 * 1000;
const CHECKS_FORCE_MS: u64 = 15 * 1000; // a forced refresh (after push / fetch) still waits this long between asks
const TOKEN_MS: u64 = 10 * 60 * 1000;
fn net_err(e: FetchError) -> String {
    match e {
        FetchError::Timeout => "GitHub did not answer in time.".into(),
        FetchError::Net(m) => format!("Could not reach GitHub: {m}"),
    }
}
fn fail(msg: impl Into<String>) -> Value {
    json!({ "ok": false, "error": msg.into() })
}
// ─────────────────────────────────────────────────────────

// ───── GithubRepos ────────────────────────────────────────────────────
type Load = Shared<BoxFuture<'static, Value>>;

struct Entry {
    at: Instant,
    value: Value,
    ttl: Duration,
}
/// A Map in insertion order (the oldest entry goes first when it grows past 300).
#[derive(Default)]
struct Cache {
    entries: Vec<(String, Entry)>,
    inflight: HashMap<String, Load>,
}

struct Inner {
    fetch: Fetch,
    list_accounts: ListAccounts,
    get_token: GetToken,
    git: Arc<Git>,
    lists: Mutex<Cache>, // login -> { at, value }
    users: Mutex<HashMap<String, Value>>,
    tokens: Mutex<HashMap<String, (Instant, String)>>,
    pulls: Mutex<Cache>,
    checks: Mutex<Cache>,
    orgs: Mutex<Cache>,
    slots: tokio::sync::Semaphore,
}

#[derive(Clone)]
pub struct GithubRepos(Arc<Inner>);

pub struct Opts {
    /// The network: fetch::net_fetch(), or a stub.
    pub fetch: Fetch,
    /// None: Git Credential Manager (gcm_accounts / gcm_token).
    pub list_accounts: Option<ListAccounts>,
    pub get_token: Option<GetToken>,
    /// The Git local_map asks about worktrees and publish hands the git half to.
    pub git: Arc<Git>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}
fn api_headers(token: Option<&str>) -> Vec<(String, String)> {
    let mut h = vec![("Accept".to_string(), "application/vnd.github+json".to_string())];
    if let Some(t) = token {
        h.push(("Authorization".into(), format!("Bearer {t}")));
    }
    h.push(("X-GitHub-Api-Version".into(), "2022-11-28".into()));
    h.push(("User-Agent".into(), "ClaudeDevTool".into()));
    h
}

impl GithubRepos {
    pub fn new(o: Opts) -> Self {
        let list_accounts = o.list_accounts.unwrap_or_else(|| Arc::new(|| gcm_accounts().boxed()));
        let get_token = o.get_token.unwrap_or_else(|| Arc::new(|l| gcm_token(l).boxed()));
        GithubRepos(Arc::new(Inner {
            fetch: o.fetch,
            list_accounts,
            get_token,
            git: o.git,
            lists: Mutex::default(),
            users: Mutex::default(),
            tokens: Mutex::default(),
            pulls: Mutex::default(),
            checks: Mutex::default(),
            orgs: Mutex::default(),
            slots: tokio::sync::Semaphore::new(4),
        }))
    }
    /// The real network, unless CAS_PUBLISH_STUB=<bare repository folder> asks for the stub
    /// (github_stub) during headless checks of Publish repository.
    pub fn from_env(git: Arc<Git>) -> Self {
        match std::env::var("CAS_PUBLISH_STUB").ok().filter(|s| !s.is_empty()) {
            Some(bare) => {
                let (fetch, list_accounts, get_token) = github_stub(&bare);
                Self::new(Opts { fetch, list_accounts: Some(list_accounts), get_token: Some(get_token), git })
            }
            None => Self::new(Opts { fetch: fetch::net_fetch(), list_accounts: None, get_token: None, git }),
        }
    }

    /// { ok, accounts: [login], current } — current is the preferred account when it is in the list.
    pub async fn accounts(&self) -> Value {
        match (self.0.list_accounts)().await {
            Ok((accounts, preferred)) => {
                let hit = accounts.iter().find(|a| preferred.as_ref().map(|p| a.to_lowercase() == p.to_lowercase()).unwrap_or(false));
                let current = hit.or(accounts.first()).cloned();
                json!({ "ok": true, "accounts": accounts, "current": current })
            }
            Err(e) => json!({ "ok": false, "error": e, "accounts": [], "current": null }),
        }
    }

    /// { ok, login, groups } or { ok: false, error } for one account; cached for five minutes.
    pub async fn list(&self, login: Option<&Value>, force: bool) -> Value {
        let key = str_or(login).to_lowercase();
        if key.is_empty() {
            return fail("No GitHub account is signed in to Git Credential Manager on this PC.");
        }
        let login = str_or(login);
        let inner = self.0.clone();
        self.cached(&self.0.lists, key, move |_| Duration::from_millis(CACHE_MS), force, Duration::ZERO, async move { inner.load(&login).await }.boxed()).await
    }

    /// The repository menu's request { login, force } for list().
    pub async fn repos(&self, req: &Value) -> Value {
        let r = if truthy(req) { Some(req) } else { None };
        self.list(field(r, "login"), truthy_opt(field(r, "force"))).await
    }

    /// Which GitHub repositories are already cloned here. paths: known local repositories. Their sibling
    /// folders and cloneDir's sub-folders are checked too, since clones usually sit side by side
    /// (Downloads\repoA, Downloads\repoB).
    /// Answers { ok, map: { 'owner/repo' (lower case): local path } } from each folder's origin URL.
    pub async fn local_map(&self, arg: Option<&Value>) -> Value {
        if arg.map(Value::is_null).unwrap_or(false) {
            return fail("Cannot destructure property 'paths' of 'object null' as it is null.");
        }
        let mut set: Vec<(String, String)> = Vec::new();
        let add = |set: &mut Vec<(String, String)>, p: &str| {
            let r = npath::resolve(p);
            let k = r.to_lowercase();
            match set.iter_mut().find(|x| x.0 == k) {
                Some(x) => x.1 = r,
                None => set.push((k, r)),
            }
        };
        let known: Vec<String> = js::array(field(arg, "paths")).iter().filter_map(|p| p.as_str().filter(|s| !s.is_empty()).map(str::to_string)).take(200).collect();
        for p in &known {
            add(&mut set, p);
        }
        let mut dirs: Vec<(String, String)> = Vec::new();
        let clone_dir = field(arg, "cloneDir").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
        for d in clone_dir.into_iter().chain(known.iter().map(|p| npath::dirname(&npath::resolve(p)))) {
            add(&mut dirs, &d);
        }
        for (_, dir) in dirs.iter().take(30) {
            let Ok(rd) = std::fs::read_dir(dir) else { continue }; // folder gone
            for d in rd.flatten().take(300) {
                let is_dir = d.file_type().map(|t| t.is_dir()).unwrap_or(false);
                let p = npath::join(dir, &d.file_name().to_string_lossy());
                if is_dir && Path::new(&npath::join(&p, ".git")).exists() {
                    add(&mut set, &p);
                }
            }
        }
        // origin's URL straight from .git/config (no git process per folder); git itself for worktrees.
        let git = self.0.git.clone();
        let origins = join_all(set.iter().map(|(_, p)| {
            let git = git.clone();
            async move {
                if !Path::new(p).exists() {
                    return None;
                }
                let url = match std::fs::read(npath::join(p, ".git\\config")) {
                    Ok(cfg) => origin_in_config(&String::from_utf8_lossy(&cfg)),
                    Err(_) => {
                        let r = git.run(p, &["config", "--get", "remote.origin.url"], RunOpts::default()).await;
                        if r.code == 0 { Some(r.stdout.trim().to_string()) } else { None }
                    }
                };
                Some(url)
            }
        }))
        .await;
        static GH_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^https://github\.com/([^/]+/[^/]+)$").expect("static regex"));
        let mut map = serde_json::Map::new();
        for ((_, p), url) in set.iter().zip(origins) {
            let Some(web) = url.flatten().and_then(|u| web_url(&u)) else { continue };
            if let Some(m) = GH_RE.captures(&web) {
                let k = m[1].to_lowercase();
                if !map.contains_key(&k) {
                    map.insert(k, json!(p));
                }
            }
        }
        json!({ "ok": true, "map": map })
    }

    /// A co-author typed as @username in the commit box: { ok, login, name, email } with the user's
    /// GitHub noreply address (id+login@users.noreply.github.com), which GitHub credits to the account,
    /// as GitHub Desktop does. Asks with the signed-in account's token when there is one; cached.
    pub async fn user(&self, handle: Option<&Value>) -> Value {
        let raw = str_or(handle);
        let login = raw.trim();
        let login = login.strip_prefix('@').unwrap_or(login).to_string();
        if !HANDLE_RE.is_match(&login) {
            return fail(format!("\"{}\" is not a GitHub username.", js::string_opt(handle)));
        }
        if let Some(hit) = lock(&self.0.users).get(&login.to_lowercase()) {
            return hit.clone();
        }
        let mut token = None;
        let a = self.accounts().await;
        if let Some(cur) = a["current"].as_str().filter(|_| a["ok"] == json!(true)) {
            token = (self.0.get_token)(cur.to_string()).await.ok().flatten();
        }
        let req = Request { method: "GET".into(), url: format!("{API}/users/{}", js::encode_uri_component(&login)), headers: api_headers(token.as_deref()), body: None };
        let r = match with_timeout(&self.0.fetch, req, TIMEOUT_MS).await {
            Ok(r) => r,
            Err(e) => return fail(net_err(e)),
        };
        if r.status == 404 {
            return fail(format!("There is no GitHub user @{login}."));
        }
        if !r.ok() {
            return fail(format!("GitHub answered {} for @{login}.", r.status));
        }
        let u = match r.json() {
            Ok(u) => u,
            Err(e) => return fail(format!("Could not reach GitHub: {e}")),
        };
        let ulogin = js::string_opt(u.get("login"));
        let name = if truthy_opt(u.get("name")) { string(&u["name"]) } else { ulogin.clone() };
        let value = json!({ "ok": true, "login": ulogin, "name": name, "email": format!("{}+{}@users.noreply.github.com", js::string_opt(u.get("id")), ulogin) });
        lock(&self.0.users).insert(login.to_lowercase(), value.clone());
        value
    }

    // ── Pull requests and CI checks for the open repository (owner/name from its GitHub remote)
    /// A cached call: map's key → { at, value, ttl }; fresh while younger than its ttl (force: younger than
    /// min). Two asks for the same key while it loads share one request.
    async fn cached(&self, map: &Mutex<Cache>, key: String, ttl_of: impl Fn(&Value) -> Duration + Send + 'static, force: bool, min: Duration, load: BoxFuture<'static, Value>) -> Value {
        let shared = {
            let mut c = lock(map);
            if let Some((_, e)) = c.entries.iter().find(|x| x.0 == key) {
                if e.at.elapsed() < if force { min } else { e.ttl } {
                    return e.value.clone();
                }
            }
            if let Some(p) = c.inflight.get(&key) {
                p.clone()
            } else {
                let p = load.shared();
                c.inflight.insert(key.clone(), p.clone());
                p
            }
        };
        let value = shared.clone().await;
        let mut c = lock(map);
        // The first asker to come back stores the answer; the rest find the load gone.
        if c.inflight.get(&key).map(|p| p.ptr_eq(&shared)).unwrap_or(false) {
            c.inflight.remove(&key);
            if value["ok"] == json!(true) {
                let e = Entry { at: Instant::now(), value: value.clone(), ttl: ttl_of(&value) };
                match c.entries.iter_mut().find(|x| x.0 == key) {
                    Some(x) => x.1 = e,
                    None => c.entries.push((key, e)),
                }
            }
            if c.entries.len() > 300 {
                c.entries.remove(0);
            }
        }
        value
    }

    /// The branch menu's Pull requests tab: the repository's open pull requests, newest first.
    /// req: { repo: 'owner/name', login, force }. → { ok, repo, login, pulls: [map_pull] } |
    /// { ok: false, signedOut, error }. Cached for a minute (Desktop refreshes on the same beat).
    pub async fn pulls(&self, req: &Value) -> Value {
        let r = if truthy(req) { Some(req) } else { None };
        let full = str_or(field(r, "repo"));
        if !FULL_RE.is_match(&full) {
            return fail("Pull requests are available for repositories on GitHub.");
        }
        let (login, token) = match self.0.token_for(field(r, "login")).await {
            Ok(t) => t,
            Err(e) => return json!({ "ok": false, "signedOut": true, "error": e }),
        };
        let inner = self.0.clone();
        let key = format!("{}|{}", login.to_lowercase(), full.to_lowercase());
        let load = async move {
            let mut all: Vec<Value> = Vec::new();
            let mut url = Some(format!("{API}/repos/{full}/pulls?state=open&per_page=100&sort=created&direction=desc"));
            let mut i = 0;
            while let (Some(u), true) = (url.clone(), i < 3) {
                let res = match inner.api(&u, &token).await {
                    Ok(r) => r,
                    Err(e) => return fail(net_err(e)),
                };
                if !res.ok() {
                    return fail(fail_text(&res, &login));
                }
                match res.json() {
                    Ok(Value::Array(page)) => all.extend(page),
                    Ok(_) => {}
                    Err(e) => return fail(format!("Could not reach GitHub: {e}")),
                }
                url = next_link(res.header("link"));
                i += 1;
            }
            let pulls: Vec<Value> = all.iter().map(|p| map_pull(p, &full)).collect();
            json!({ "ok": true, "repo": full, "login": login, "pulls": pulls })
        }
        .boxed();
        self.cached(&self.0.pulls, key, |_| Duration::from_millis(PULLS_MS), truthy_opt(field(r, "force")), Duration::ZERO, load).await
    }

    /// The combined CI status of one commit: its check runs and its legacy commit statuses together, as
    /// Desktop's commit status store asks for them, with the commit's Actions workflow runs (one row per run)
    /// in place of the Actions jobs. req: { repo, ref (a commit sha), login, force }.
    /// → { ok, ref, state (null when there are no checks), title, summary, checks }. A pending result is
    /// asked again after a minute, a finished one after five; force (after a push or fetch) after 15 s.
    pub async fn checks(&self, req: &Value) -> Value {
        static REF_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^[0-9a-f]{7,40}$").expect("static regex"));
        let r = if truthy(req) { Some(req) } else { None };
        let full = str_or(field(r, "repo"));
        let rf = str_or(field(r, "ref"));
        if !FULL_RE.is_match(&full) {
            return fail("Checks are available for repositories on GitHub.");
        }
        if !REF_RE.is_match(&rf) {
            return fail("Unknown commit.");
        }
        let (login, token) = match self.0.token_for(field(r, "login")).await {
            Ok(t) => t,
            Err(e) => return json!({ "ok": false, "signedOut": true, "error": e }),
        };
        let inner = self.0.clone();
        let key = format!("{}@{}", full.to_lowercase(), rf.to_lowercase());
        let load = async move {
            let (runs_url, st_url) = (format!("{API}/repos/{full}/commits/{rf}/check-runs?per_page=100&filter=latest"), format!("{API}/repos/{full}/commits/{rf}/status?per_page=100"));
            let wf_url = format!("{API}/repos/{full}/actions/runs?head_sha={rf}&per_page=100");
            let (runs, st, wf) = tokio::join!(inner.api(&runs_url, &token), inner.api(&st_url, &token), inner.api(&wf_url, &token));
            // The commit's Actions workflow runs, newest per workflow and event. When there are any, they stand in
            // for the Actions jobs below; when the list cannot be read, the jobs show as before.
            let mut wf_rows: Vec<Value> = Vec::new();
            let wf_body = match &wf {
                Ok(w) if w.ok() => w.json().ok(),
                _ => None,
            };
            if let Some(b) = wf_body.as_ref() {
                let mut latest: Vec<(String, &Value)> = Vec::new();
                for x in js::array(b.get("workflow_runs")) {
                    let k = format!("{}|{}", js::string_opt(x.get("workflow_id")), js::string_opt(x.get("event")));
                    match latest.iter_mut().find(|l| l.0 == k) {
                        Some(cur) => {
                            if js::number(x.get("id")) > js::number(cur.1.get("id")) {
                                cur.1 = x;
                            }
                        }
                        None => latest.push((k, x)),
                    }
                }
                wf_rows = latest.into_iter().map(|(_, x)| check_from_workflow_run(x)).collect();
            }
            let (runs, st) = match (runs, st) {
                (Ok(a), Ok(b)) => (a, b),
                (Err(e), _) | (_, Err(e)) => return fail(net_err(e)),
            };
            if !runs.ok() && !st.ok() {
                return fail(fail_text(&runs, &login));
            }
            let mut list = Vec::new();
            if st.ok() {
                let b = match st.json() {
                    Ok(b) => b,
                    Err(e) => return fail(format!("Could not reach GitHub: {e}")),
                };
                for s in js::array(b.get("statuses")) {
                    list.push(check_from_status(s));
                }
            }
            if runs.ok() {
                let b = match runs.json() {
                    Ok(b) => b,
                    Err(e) => return fail(format!("Could not reach GitHub: {e}")),
                };
                // The newest run per name (a re-run replaces the old one).
                let mut latest: Vec<(String, &Value)> = Vec::new();
                for x in js::array(b.get("check_runs")) {
                    let k = js::string_opt(x.get("name"));
                    match latest.iter_mut().find(|l| l.0 == k) {
                        Some(cur) => {
                            if js::number(x.get("id")) > js::number(cur.1.get("id")) {
                                cur.1 = x;
                            }
                        }
                        None => latest.push((k, x)),
                    }
                }
                for (_, x) in latest {
                    let actions = x.get("app").and_then(|a| a.get("slug")).and_then(Value::as_str) == Some("github-actions");
                    if !(actions && !wf_rows.is_empty()) {
                        list.push(check_from_run(x));
                    }
                }
            }
            list.extend(wf_rows);
            spread(json!({ "ok": true, "ref": rf }), combine_checks(&list))
        }
        .boxed();
        let ttl = |v: &Value| Duration::from_millis(if v["state"] == json!("pending") { CHECKS_PENDING_MS } else { CHECKS_DONE_MS });
        self.cached(&self.0.checks, key, ttl, truthy_opt(field(r, "force")), Duration::from_millis(CHECKS_FORCE_MS), load).await
    }

    /// Test hook: makes a cached checks answer older by ms (the JS test moves checkCache's `at` back).
    #[doc(hidden)]
    pub fn age_checks(&self, key: &str, ms: u64) {
        let mut c = lock(&self.0.checks);
        if let Some((_, e)) = c.entries.iter_mut().find(|x| x.0 == key) {
            e.at = e.at.checked_sub(Duration::from_millis(ms)).unwrap_or(e.at);
        }
    }

    // ── Publish repository (GitHub Desktop's Publish dialog)
    /// The organizations the account belongs to, A-Z, for the Publish dialog's Organization list. As Desktop's
    /// fetchOrgs, a failure is an empty list. req: { login }. → { ok, login, orgs: [login] } | { ok: false, signedOut, error }
    pub async fn orgs(&self, req: &Value) -> Value {
        let r = if truthy(req) { Some(req) } else { None };
        let (login, token) = match self.0.token_for(field(r, "login")).await {
            Ok(t) => t,
            Err(e) => return json!({ "ok": false, "signedOut": true, "error": e }),
        };
        let inner = self.0.clone();
        let key = login.to_lowercase();
        let load = async move {
            let mut orgs: Vec<String> = Vec::new();
            let mut url = Some(format!("{API}/user/orgs?per_page=100"));
            let mut i = 0;
            while let (Some(u), true) = (url.clone(), i < 5) {
                let Ok(res) = inner.api(&u, &token).await else { break };
                if !res.ok() {
                    break;
                }
                let Ok(page) = res.json() else { break };
                for o in js::array(Some(&page)) {
                    if truthy(o) && truthy_opt(o.get("login")) {
                        orgs.push(string(&o["login"]));
                    }
                }
                url = next_link(res.header("link"));
                i += 1;
            }
            orgs.sort_by(|a, b| js::locale_cmp_base(a, b));
            json!({ "ok": true, "login": login, "orgs": orgs })
        }
        .boxed();
        self.cached(&self.0.orgs, key, |_| Duration::from_millis(CACHE_MS), truthy_opt(field(r, "force")), Duration::ZERO, load).await
    }

    /// Publish repository: creates the repository on GitHub (POST /user/repos, or /orgs/{org}/repos for an
    /// organization), then git adds origin, pushes and sets origin/HEAD (Git::publish_to). Offered only for a
    /// repository with no remote at all. req: { repo, name (sanitized as Desktop does), description, private,
    /// org, login }. → { ok, fullName, htmlUrl, cloneUrl, private, pushed } | { ok: false, error, created? }
    pub async fn publish(&self, req: &Value, progress: Option<Progress>) -> Value {
        let r = if truthy(req) { Some(req) } else { None };
        let name = sanitized_repo_name(str_or(field(r, "name")).trim());
        if name.is_empty() {
            return fail("Enter a name for the repository.");
        }
        let org = if truthy_opt(field(r, "org")) { Some(str_or(field(r, "org"))) } else { None };
        if let Some(o) = &org {
            if !HANDLE_RE.is_match(o) {
                return fail(format!("\"{o}\" is not a GitHub organization."));
            }
        }
        let info = self.0.git.info(field(r, "repo").unwrap_or(&NULL)).await;
        if info["ok"] != json!(true) {
            return json!({ "ok": false, "error": info["error"] });
        }
        if !js::array(info.get("remotes")).is_empty() {
            return fail("This repository already has a remote, so there is nothing to publish.");
        }
        let (login, token) = match self.0.token_for(field(r, "login")).await {
            Ok(t) => t,
            Err(e) => return json!({ "ok": false, "signedOut": true, "error": e }),
        };
        let url = match &org {
            Some(o) => format!("{API}/orgs/{}/repos", js::encode_uri_component(o)),
            None => format!("{API}/user/repos"),
        };
        let body = json!({ "name": name, "description": str_or(field(r, "description")), "private": field(r, "private") != Some(&json!(false)) });
        let mut headers = api_headers(Some(&token));
        headers.insert(2, ("Content-Type".into(), "application/json".into()));
        let post = Request { method: "POST".into(), url, headers, body: Some(body.to_string()) };
        let res = match with_timeout(&self.0.fetch, post, TIMEOUT_MS).await {
            Ok(res) => res,
            Err(FetchError::Timeout) => return fail("GitHub did not answer in time."),
            Err(FetchError::Net(_)) => return fail("Unable to publish repository. Please check if you have an internet connection and try again."),
        };
        if !res.ok() {
            if let (Some(o), false) = (&org, res.status == 401) {
                return fail(format!("Unable to create repository for organization '{o}'. Verify that the repository does not already exist and that you have permission to create a repository there."));
            }
            let body = res.json().ok().filter(truthy);
            let why = body
                .as_ref()
                .and_then(|b| b.get("errors"))
                .and_then(Value::as_array)
                .map(|errs| {
                    errs.iter()
                        .map(|e| {
                            let m = e.get("message").filter(|m| truthy(m)).or(e.get("code")).filter(|m| truthy(m));
                            if truthy(e) { m.map(string).unwrap_or_default() } else { String::new() }
                        })
                        .filter(|s| !s.is_empty())
                        .collect::<Vec<_>>()
                        .join("; ")
                })
                .unwrap_or_default();
            let message = body.as_ref().and_then(|b| b.get("message")).filter(|m| truthy(m));
            let error = match (res.status == 401, message) {
                (false, Some(m)) => format!("{}{}", string(m), if why.is_empty() { String::new() } else { format!(" ({why})") }),
                _ => fail_text(&res, &login),
            };
            return fail(error);
        }
        let made = match res.json() {
            Ok(m) => m,
            Err(_) => return fail("Unable to publish repository. Please check if you have an internet connection and try again."),
        };
        let out = json!({ "fullName": str_or(made.get("full_name")), "htmlUrl": str_or(made.get("html_url")), "cloneUrl": str_or(made.get("clone_url")), "private": truthy_opt(made.get("private")) });
        let g = self.0.git.publish_to(&info["repo"], &out["cloneUrl"], progress).await;
        if g["ok"] != json!(true) {
            let full = out["fullName"].as_str().unwrap_or("").to_string();
            let pushed = if g.get("pushed").map(Value::is_array).unwrap_or(false) { g["pushed"].clone() } else { json!([]) };
            return spread(spread(json!({ "ok": false, "created": true }), out), json!({ "pushed": pushed, "error": format!("{full} was created on GitHub, but publishing it failed: {}", js::string_opt(g.get("error"))) }));
        }
        spread(spread(json!({ "ok": true }), out), json!({ "pushed": g["pushed"] }))
    }

    /// The page's github:* channels (forwarded by prefix, plus github:publish, which ipc.rs routes by
    /// hand to stream the push as 'git:progress' { repo, op: 'push', line } to the calling window).
    /// The group is "safe": a failure answers { ok: false, error }.
    pub async fn call(&self, name: &str, args: &[Value], window: &str) -> CallResult {
        let a = |i: usize| args.get(i).unwrap_or(&NULL);
        Ok(match name.strip_prefix("github:").unwrap_or(name) {
            "accounts" => self.accounts().await,
            "repos" => self.repos(a(0)).await,
            "localMap" => self.local_map(args.first()).await,
            "user" => self.user(args.first()).await,
            "pulls" => self.pulls(a(0)).await,
            "checks" => self.checks(a(0)).await,
            "orgs" => self.orgs(a(0)).await,
            "publish" => {
                let req = a(0);
                let repo = if truthy(req) { req.get("repo").cloned().unwrap_or(Value::Null) } else { req.clone() };
                let emitter = self.0.git.emitter().clone();
                let window = window.to_string();
                let progress: Progress = Arc::new(move |line| emitter.emit_to(&window, "git:progress", json!({ "repo": repo, "op": "push", "line": line })));
                self.publish(req, Some(progress)).await
            }
            other => return Err(format!("No handler registered for 'github:{other}'")),
        })
    }
}

impl Inner {
    async fn load(&self, login: &str) -> Value {
        let token = (self.get_token)(login.to_string()).await.ok().flatten();
        let Some(token) = token.filter(|t| !t.is_empty()) else {
            return fail(format!("Git Credential Manager has no GitHub token for {login}. Sign in once with git (push or fetch) as {login}."));
        };
        let get = |url: String| {
            let req = Request { method: "GET".into(), url, headers: api_headers(Some(&token)), body: None };
            with_timeout(&self.fetch, req, TIMEOUT_MS)
        };
        let fail_of = |r: &Response| {
            if r.status == 401 {
                return format!("GitHub rejected the saved token for {login}. Sign in again with git (push or fetch) as {login}.");
            }
            if r.status == 403 && r.header("x-ratelimit-remaining") == Some("0") {
                return "GitHub rate limit reached. Try again in a few minutes.".into();
            }
            format!("GitHub answered {}.", r.status)
        };
        let u = match get(format!("{API}/user")).await {
            Ok(u) => u,
            Err(e) => return fail(net_err(e)),
        };
        if !u.ok() {
            return fail(fail_of(&u));
        }
        let me = match u.json() {
            Ok(m) => m,
            Err(e) => return fail(format!("Could not reach GitHub: {e}")),
        };
        let mut all: Vec<Value> = Vec::new();
        let mut url = Some(format!("{API}/user/repos?per_page=100&affiliation=owner,collaborator,organization_member&sort=full_name"));
        let mut i = 0;
        while let (Some(next), true) = (url.clone(), i < MAX_PAGES) {
            let r = match get(next).await {
                Ok(r) => r,
                Err(e) => return fail(net_err(e)),
            };
            if !r.ok() {
                return fail(fail_of(&r));
            }
            match r.json() {
                Ok(Value::Array(page)) => all.extend(page),
                Ok(_) => {}
                Err(e) => return fail(format!("Could not reach GitHub: {e}")),
            }
            url = next_link(r.header("link"));
            i += 1;
        }
        let name = me.get("login").filter(|l| truthy(l)).map(string).unwrap_or_else(|| login.to_string());
        let count = all.len();
        json!({ "ok": true, "login": name, "groups": group_repos(&Value::Array(all), &name), "count": count })
    }

    /// The signed-in account's token, kept in this process for a while so a list and its checks do not ask
    /// Git Credential Manager each time. login: the account the page uses, else GCM's current one.
    /// → (login, token) | Err(error) (signed out).
    async fn token_for(&self, login: Option<&Value>) -> Result<(String, String), String> {
        let mut who = str_or(login).trim().to_string();
        if who.is_empty() {
            if let Ok((accounts, preferred)) = (self.list_accounts)().await {
                let hit = accounts.iter().find(|a| preferred.as_ref().map(|p| a.to_lowercase() == p.to_lowercase()).unwrap_or(false));
                who = hit.or(accounts.first()).cloned().unwrap_or_default();
            }
        }
        if who.is_empty() {
            return Err("No GitHub account is signed in to Git Credential Manager on this PC. Push or fetch once with git to sign in.".into());
        }
        if let Some((at, token)) = lock(&self.tokens).get(&who.to_lowercase()) {
            if at.elapsed() < Duration::from_millis(TOKEN_MS) {
                return Ok((who, token.clone()));
            }
        }
        let token = (self.get_token)(who.clone()).await.ok().flatten().filter(|t| !t.is_empty());
        let Some(token) = token else {
            return Err(format!("Git Credential Manager has no GitHub token for {who}. Sign in once with git (push or fetch) as {who}."));
        };
        lock(&self.tokens).insert(who.to_lowercase(), (Instant::now(), token.clone()));
        Ok((who, token))
    }

    /// GET with the token; at most four at a time (a pull request list asks for many checks).
    async fn api(&self, url: &str, token: &str) -> Result<Response, FetchError> {
        let _slot = self.slots.acquire().await.map_err(|e| FetchError::Net(e.to_string()))?;
        let req = Request { method: "GET".into(), url: url.to_string(), headers: api_headers(Some(token)), body: None };
        with_timeout(&self.fetch, req, TIMEOUT_MS).await
    }
}

/// origin's url in a .git/config's text.
fn origin_in_config(cfg: &str) -> Option<String> {
    static SEC_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?i)\[remote\s+"origin"\]([^\[]*)"#).expect("static regex"));
    static URL_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?im)^\s*url\s*=\s*([^\n]+?)\s*$").expect("static regex"));
    let sec = SEC_RE.captures(cfg)?;
    let sec = sec.get(1)?.as_str().replace("\r\n", "\n");
    URL_RE.captures(&sec).map(|m| m[1].to_string())
}

fn spread(a: Value, b: Value) -> Value {
    let mut m = match a {
        Value::Object(m) => m,
        _ => serde_json::Map::new(),
    };
    if let Value::Object(b) = b {
        m.extend(b);
    }
    Value::Object(m)
}
// ─────────────────────────────────────────────────────────

// ───── Publish stub ────────────────────────────────────────────────────
/// Dev aid (githubStub): CAS_PUBLISH_STUB=<bare repository folder> stands in for GitHub during
/// headless checks of Publish repository: a fake signed-in account, and every call answered here (a create
/// answers with that folder as the clone URL), so nothing reaches GitHub and no real repository is made.
pub fn github_stub(bare: &str) -> (Fetch, ListAccounts, GetToken) {
    let bare = bare.to_string();
    let fetch: Fetch = Arc::new(move |req: Request| {
        let bare = bare.clone();
        async move {
            static ORG_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"/orgs/([^/]+)/repos$").expect("static regex"));
            let u = req.url.clone();
            if req.method == "POST" {
                let b: Value = serde_json::from_str(req.body.as_deref().unwrap_or("{}")).map_err(|e| e.to_string())?;
                let owner = ORG_RE.captures(&u).map(|m| m[1].to_string()).unwrap_or_else(|| "stub-user".into());
                let name = js::string_opt(b.get("name"));
                return Ok(stub_reply(201, json!({ "full_name": format!("{owner}/{name}"), "html_url": format!("https://github.com/{owner}/{name}"), "clone_url": bare, "private": truthy_opt(b.get("private")) })));
            }
            if u.contains("/user/orgs") {
                return Ok(stub_reply(200, json!([{ "login": "stub-org" }])));
            }
            if u.ends_with("/user") {
                return Ok(stub_reply(200, json!({ "login": "stub-user" })));
            }
            if u.contains("/user/repos") {
                return Ok(stub_reply(200, json!([])));
            }
            Ok(stub_reply(404, json!({ "message": "Not Found" })))
        }
        .boxed()
    });
    let list: ListAccounts = Arc::new(|| async { Ok((vec!["stub-user".to_string()], Some("stub-user".to_string()))) }.boxed());
    let token: GetToken = Arc::new(|_| async { Ok(Some("stub-token".to_string())) }.boxed());
    (fetch, list, token)
}
/// The stub's answers carry no headers (headers.get answers null).
fn stub_reply(status: u16, body: Value) -> Response {
    Response { status, headers: vec![], body: body.to_string().into_bytes() }
}
// ─────────────────────────────────────────────────────────

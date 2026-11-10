// Port of the Publish repository tests in test/github-repos.test.js. ───── Publish repository ──────────────
// GitHub is a stub that records each request; the "created" repository's clone URL is a local bare
// repository, so the real push, upstream and set-head run without the network. Global git config is a
// temporary file (GIT_CONFIG_GLOBAL, one for this whole test binary), so init.defaultBranch and the
// identity never come from this PC.
mod support;
use cdt_git::fetch::{Fetch, Request, Response};
use cdt_git::git::Progress;
use cdt_git::github_repos::*;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex, OnceLock};
use support::*;

fn global_config() {
    static DIR: OnceLock<Tmp> = OnceLock::new();
    let d = DIR.get_or_init(|| Tmp::new("cas-publish-global-"));
    std::env::set_var("GIT_CONFIG_GLOBAL", d.join("gitconfig"));
}
fn res(status: u16, body: Value) -> Response {
    Response::json_body(status, &body)
}
fn token(t: Option<&'static str>) -> GetToken {
    Arc::new(move |_| Box::pin(async move { Ok(t.map(str::to_string)) }))
}
fn accounts(list: &[&str], preferred: Option<&str>) -> ListAccounts {
    let list: Vec<String> = list.iter().map(|s| s.to_string()).collect();
    let preferred = preferred.map(str::to_string);
    Arc::new(move || {
        let (l, p) = (list.clone(), preferred.clone());
        Box::pin(async move { Ok((l, p)) })
    })
}

#[derive(Clone, Debug)]
struct Call {
    url: String,
    method: String,
    auth: Option<String>,
    body: Value,
}
type Answer = Arc<Mutex<Box<dyn Fn(&str, &Value) -> Response + Send + Sync>>>;

#[tokio::test]
async fn publish_post_creates_it_origin_added_branches_pushed_with_upstream_origin_head_set_the_token_never_comes_back() {
    if !has_git() {
        return;
    }
    global_config();
    const TOKEN: &str = "SECRET-TOKEN-4f9a";
    let root = Tmp::new("cas-publish-");
    let dir = root.join("my repo!");
    let bare = root.join("remote.git");
    std::fs::create_dir(&dir).unwrap();
    sh(root.path(), &["init", "-q", "--bare", "-b", "main", &bare]);
    let sh = |a: &[&str]| support::sh(&dir, a);
    sh(&["init", "-q", "-b", "main"]);
    for (k, v) in [("user.name", "T"), ("user.email", "t@example.com"), ("commit.gpgsign", "false")] {
        sh(&["config", k, v]);
    }
    write(&dir, "a.txt", "a\n");
    sh(&["add", "-A"]);
    sh(&["commit", "-qm", "one"]);
    sh(&["switch", "-q", "-c", "feature"]);
    write(&dir, "b.txt", "b\n");
    sh(&["add", "-A"]);
    sh(&["commit", "-qm", "two"]);
    let calls: Arc<Mutex<Vec<Call>>> = Arc::default();
    let b2 = bare.clone();
    let answer: Answer = Arc::new(Mutex::new(Box::new(move |_url: &str, body: &Value| {
        let name = body["name"].as_str().unwrap_or("").to_string();
        res(201, json!({ "full_name": format!("kim/{name}"), "html_url": format!("https://github.com/kim/{name}"), "clone_url": b2, "private": body["private"] }))
    })));
    let (c2, a2) = (calls.clone(), answer.clone());
    let fetch: Fetch = Arc::new(move |req: Request| {
        let body: Value = req.body.as_deref().map(|b| serde_json::from_str(b).unwrap()).unwrap_or(Value::Null);
        c2.lock().unwrap().push(Call { url: req.url.clone(), method: req.method.clone(), auth: req.header("Authorization").map(str::to_string), body: body.clone() });
        let r = if req.url.contains("/user/orgs") { res(200, json!([{ "login": "zeta-org" }, { "login": "Alpha-Org" }])) } else { (a2.lock().unwrap())(&req.url, &body) };
        Box::pin(async move { Ok(r) })
    });
    let gr = GithubRepos::new(Opts { fetch, list_accounts: Some(accounts(&["kim"], Some("kim"))), get_token: Some(token(Some(TOKEN))), git: Arc::new(git()) });
    let lines: Arc<Mutex<Vec<Value>>> = Arc::default();
    let l2 = lines.clone();
    let progress: Progress = Arc::new(move |l| l2.lock().unwrap().push(l));
    let r = gr.publish(&json!({ "repo": dir, "name": "my repo!", "description": "Demo", "private": true, "login": "kim" }), Some(progress)).await;
    assert_ok!(r);
    // The create call: POST /user/repos with the sanitized name, the token only as Authorization.
    let post = calls.lock().unwrap().iter().find(|c| c.method == "POST").unwrap().clone();
    assert_eq!(post.url, "https://api.github.com/user/repos");
    assert_eq!(post.body, json!({ "name": "my-repo-", "description": "Demo", "private": true }));
    assert_eq!(post.auth.as_deref(), Some(format!("Bearer {TOKEN}").as_str()));
    assert_eq!(r["fullName"], "kim/my-repo-");
    // origin added; the default branch (main) went first, then the current one, each with its upstream.
    assert_eq!(sh(&["remote", "get-url", "origin"]).trim(), bare);
    assert_eq!(r["pushed"], json!(["main", "feature"]));
    let listed = support::sh(&bare, &["branch", "--list"]);
    assert!(listed.contains("feature") && listed.contains("main"));
    assert_eq!(sh(&["rev-parse", "--abbrev-ref", "feature@{upstream}"]).trim(), "origin/feature");
    assert_eq!(sh(&["rev-parse", "--abbrev-ref", "main@{upstream}"]).trim(), "origin/main");
    assert_eq!(sh(&["symbolic-ref", "refs/remotes/origin/HEAD"]).trim(), "refs/remotes/origin/main", "remote set-head origin -a");
    // Nothing the page sees carries the token: the result, the progress lines, an organization list.
    let orgs = gr.orgs(&json!({ "login": "kim" })).await;
    assert_eq!(orgs["orgs"], json!(["Alpha-Org", "zeta-org"]));
    for v in [r.clone(), Value::Array(lines.lock().unwrap().clone()), orgs] {
        assert!(!v.to_string().contains(TOKEN), "token never in a page-facing value");
    }
    // A repository with a remote is not published again, and GitHub is not asked.
    let n = calls.lock().unwrap().len();
    let again = gr.publish(&json!({ "repo": dir, "name": "x", "login": "kim" }), None).await;
    assert_eq!(again["ok"], false);
    assert!(again["error"].as_str().unwrap().contains("already has a remote"));
    assert_eq!(calls.lock().unwrap().len(), n);
    // GitHub's refusal comes back as its message; an organization's as Desktop words it. No token either way.
    sh(&["remote", "remove", "origin"]);
    *answer.lock().unwrap() = Box::new(|_, _| res(422, json!({ "message": "Repository creation failed.", "errors": [{ "resource": "Repository", "code": "custom", "field": "name", "message": "name already exists on this account" }] })));
    let taken = gr.publish(&json!({ "repo": dir, "name": "my-repo-", "login": "kim" }), None).await;
    assert_eq!(taken["ok"], false);
    assert_eq!(taken["error"], "Repository creation failed. (name already exists on this account)");
    let in_org = gr.publish(&json!({ "repo": dir, "name": "my-repo-", "org": "zeta-org", "private": false, "login": "kim" }), None).await;
    assert!(in_org["error"].as_str().unwrap().contains("Unable to create repository for organization 'zeta-org'"));
    let org_post = calls.lock().unwrap().iter().filter(|c| c.method == "POST").last().unwrap().clone();
    assert_eq!(org_post.url, "https://api.github.com/orgs/zeta-org/repos");
    assert_eq!(org_post.body["private"], false);
    for v in [&taken, &in_org] {
        assert!(!v.to_string().contains(TOKEN));
    }
    assert_eq!(sh(&["remote"]).trim(), "", "a refused create adds no remote");
    assert_eq!(gr.publish(&json!({ "repo": dir, "name": "  ", "login": "kim" }), None).await["ok"], false);
}

#[tokio::test]
async fn publish_an_unborn_repository_gets_its_remote_and_no_push_signed_out_asks_nothing() {
    if !has_git() {
        return;
    }
    global_config();
    let root = Tmp::new("cas-publish-unborn-");
    let dir = root.join("fresh");
    std::fs::create_dir(&dir).unwrap();
    sh(&dir, &["init", "-q", "-b", "main"]);
    let asked = Arc::new(Mutex::new(0usize));
    let a2 = asked.clone();
    let fetch: Fetch = Arc::new(move |req: Request| {
        *a2.lock().unwrap() += 1;
        let private = serde_json::from_str::<Value>(req.body.as_deref().unwrap_or("{}")).unwrap()["private"].clone();
        Box::pin(async move { Ok(res(201, json!({ "full_name": "kim/fresh", "html_url": "https://github.com/kim/fresh", "clone_url": "https://github.com/kim/fresh.git", "private": private }))) })
    });
    let out = GithubRepos::new(Opts { fetch: fetch.clone(), list_accounts: Some(accounts(&[], None)), get_token: Some(token(None)), git: Arc::new(git()) })
        .publish(&json!({ "repo": dir, "name": "fresh" }), None)
        .await;
    assert_eq!(out["signedOut"], true);
    assert_eq!(*asked.lock().unwrap(), 0);
    let gr = GithubRepos::new(Opts { fetch, list_accounts: Some(accounts(&["kim"], Some("kim"))), get_token: Some(token(Some("tok"))), git: Arc::new(git()) });
    let r = gr.publish(&json!({ "repo": dir, "name": "fresh", "login": "kim" }), None).await;
    assert_ok!(r);
    assert_eq!(r["pushed"], json!([]));
    assert_eq!(r["private"], true, "private unless asked otherwise");
    assert_eq!(sh(&dir, &["remote", "get-url", "origin"]).trim(), "https://github.com/kim/fresh.git");
}

#[tokio::test]
async fn cas_publish_stub_answers_for_github_and_call_streams_the_push_to_the_window() {
    if !has_git() {
        return;
    }
    global_config();
    let root = Tmp::new("cas-publish-stub-");
    let dir = root.join("proj");
    let bare = root.join("remote.git");
    std::fs::create_dir(&dir).unwrap();
    sh(root.path(), &["init", "-q", "--bare", "-b", "main", &bare]);
    init_repo(&dir);
    write(&dir, "a.txt", "a\n");
    sh(&dir, &["add", "-A"]);
    sh(&dir, &["commit", "-qm", "one"]);
    let (fetch, list_accounts, get_token) = github_stub(&bare);
    let rec = cdt_core::Recorder::new();
    let g = Arc::new(cdt_git::Git::with_trash(rec.clone(), rm_trash()));
    let gr = GithubRepos::new(Opts { fetch, list_accounts: Some(list_accounts), get_token: Some(get_token), git: g });
    assert_eq!(gr.call("github:accounts", &[], "gh").await.unwrap(), json!({ "ok": true, "accounts": ["stub-user"], "current": "stub-user" }));
    assert_eq!(gr.call("github:orgs", &[json!({})], "gh").await.unwrap()["orgs"], json!(["stub-org"]));
    let r = gr.call("github:publish", &[json!({ "repo": dir, "name": "proj" })], "gh").await.unwrap();
    assert_ok!(r);
    assert_eq!((r["fullName"].clone(), r["cloneUrl"].clone(), r["pushed"].clone()), (json!("stub-user/proj"), json!(bare), json!(["main"])));
    let ev = rec.events();
    assert!(!ev.is_empty());
    assert!(ev.iter().all(|(label, name, p)| label.as_deref() == Some("gh") && name == "git:progress" && p["op"] == "push" && p["repo"] == json!(dir)));
    assert!(gr.call("github:nope", &[], "gh").await.is_err());
}
// ─────────────────────────────────────────────────────────

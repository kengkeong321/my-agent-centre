// Port of test/github-repos.test.js (Publish repository is in github_publish.rs): paging, grouping by owner,
// errors and the cache, against a fake GitHub.
mod support;
use cdt_git::fetch::{Fetch, Request, Response};
use cdt_git::github_repos::*;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use support::git;

fn repo(owner: &str, name: &str, private: bool) -> Value {
    json!({ "name": name, "full_name": format!("{owner}/{name}"), "private": private, "owner": { "login": owner }, "clone_url": format!("https://github.com/{owner}/{name}.git"), "html_url": format!("https://github.com/{owner}/{name}") })
}
fn res(status: u16, body: Value, headers: &[(&str, &str)]) -> Response {
    let mut r = Response::json_body(status, &body);
    r.headers = headers.iter().map(|(k, v)| (k.to_lowercase(), v.to_string())).collect();
    r
}
type Calls = Arc<Mutex<Vec<(String, Option<String>)>>>;
/// A fetch answering with f(url), recording (url, Authorization).
fn fake(f: impl Fn(&str) -> Response + Send + Sync + 'static) -> (Fetch, Calls) {
    let calls: Calls = Arc::default();
    let c = calls.clone();
    let f = Arc::new(f);
    let fetch: Fetch = Arc::new(move |req: Request| {
        c.lock().unwrap().push((req.url.clone(), req.header("Authorization").map(str::to_string)));
        let r = f(&req.url);
        Box::pin(async move { Ok(r) })
    });
    (fetch, calls)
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
fn gr(fetch: Fetch, get_token: Option<GetToken>, list: Option<ListAccounts>) -> GithubRepos {
    GithubRepos::new(Opts { fetch, list_accounts: list, get_token, git: Arc::new(git()) })
}

#[test]
fn next_link_finds_rel_next_only() {
    assert_eq!(next_link(Some(r#"<https://api.github.com/user/repos?page=2>; rel="next", <https://api.github.com/user/repos?page=5>; rel="last""#)).as_deref(), Some("https://api.github.com/user/repos?page=2"));
    assert_eq!(next_link(Some(r#"<https://api.github.com/user/repos?page=1>; rel="prev""#)), None);
    assert_eq!(next_link(None), None);
}

#[test]
fn group_repos_other_owners_a_z_own_account_last_repos_a_z_private_flag_kept() {
    let g = group_repos(&json!([repo("me", "zeta", false), repo("bantu2udev1", "myInsurAPI", true), repo("me", "alpha", false), repo("Bantu2U-Holdings-Sdn-Bhd", "advisorv2", true), repo("bantu2udev1", "Bantu2U_Center-Module", true)]), "Me");
    let owners: Vec<&str> = g.as_array().unwrap().iter().map(|x| x["owner"].as_str().unwrap()).collect();
    assert_eq!(owners, vec!["Bantu2U-Holdings-Sdn-Bhd", "bantu2udev1", "me"]);
    let names = |i: usize| g[i]["repos"].as_array().unwrap().iter().map(|r| r["name"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    assert_eq!(names(1), vec!["Bantu2U_Center-Module", "myInsurAPI"]);
    assert_eq!(names(2), vec!["alpha", "zeta"]);
    assert_eq!(g[0]["repos"][0]["private"], true);
    assert_eq!(g[0]["repos"][0]["cloneUrl"], "https://github.com/Bantu2U-Holdings-Sdn-Bhd/advisorv2.git");
}

#[tokio::test]
async fn list_follows_pages_sends_the_token_only_as_authorization_and_caches() {
    let (fetch, calls) = fake(|url| {
        if url.ends_with("/user") {
            res(200, json!({ "login": "kengkeong321" }), &[])
        } else if url.contains("page=2") {
            res(200, json!([repo("kengkeong321", "my-agent-centre", true)]), &[])
        } else {
            res(200, json!([repo("bantu2udev1", "myInsurAPI", true)]), &[("link", r#"<https://api.github.com/user/repos?page=2>; rel="next""#)])
        }
    });
    let g = gr(fetch, Some(token(Some("tok123"))), Some(accounts(&["kengkeong321"], None)));
    let login = json!("kengkeong321");
    let r = g.list(Some(&login), false).await;
    assert_eq!(r["ok"], true);
    assert_eq!(r["count"], 2);
    let owners: Vec<&str> = r["groups"].as_array().unwrap().iter().map(|x| x["owner"].as_str().unwrap()).collect();
    assert_eq!(owners, vec!["bantu2udev1", "kengkeong321"]);
    assert_eq!(calls.lock().unwrap().len(), 3);
    assert!(calls.lock().unwrap().iter().all(|c| c.1.as_deref() == Some("Bearer tok123")));
    assert!(!r.to_string().contains("tok123"), "token never in the result");
    g.list(Some(&login), false).await;
    assert_eq!(calls.lock().unwrap().len(), 3, "second call served from cache");
    g.list(Some(&login), true).await;
    assert_eq!(calls.lock().unwrap().len(), 6, "force reloads");
}

#[tokio::test]
async fn list_no_token_rejected_token_rate_limit() {
    let none = gr(fake(|_| res(200, json!({}), &[])).0, Some(token(None)), None);
    assert!(none.list(Some(&json!("Halol12332")), false).await["error"].as_str().unwrap().contains("no GitHub token for Halol12332"));
    let bad = gr(fake(|_| res(401, json!({}), &[])).0, Some(token(Some("t"))), None);
    assert!(bad.list(Some(&json!("x")), false).await["error"].as_str().unwrap().contains("rejected the saved token"));
    let limited = gr(fake(|_| res(403, json!({}), &[("x-ratelimit-remaining", "0")])).0, Some(token(Some("t"))), None);
    assert!(limited.list(Some(&json!("x")), false).await["error"].as_str().unwrap().contains("rate limit"));
    let empty = gr(fake(|_| res(200, json!({}), &[])).0, Some(token(Some("t"))), None);
    assert_eq!(empty.list(Some(&json!("")), false).await["ok"], false);
}

#[tokio::test]
async fn accounts_picks_the_preferred_account_when_present() {
    let g = gr(fake(|_| res(404, json!({}), &[])).0, None, Some(accounts(&["Halol12332", "kengkeong321"], Some("KengKeong321"))));
    assert_eq!(g.accounts().await, json!({ "ok": true, "accounts": ["Halol12332", "kengkeong321"], "current": "kengkeong321" }));
    let g2 = gr(fake(|_| res(404, json!({}), &[])).0, None, Some(accounts(&["Halol12332"], None)));
    assert_eq!(g2.accounts().await["current"], "Halol12332");
}

#[tokio::test]
async fn user_resolves_a_co_author_handle_to_the_noreply_address_with_the_token_and_caches() {
    let (fetch, calls) = fake(|url| {
        if url.ends_with("/users/octo-cat") {
            res(200, json!({ "login": "octo-cat", "id": 42, "name": "Octo Cat" }), &[])
        } else if url.ends_with("/users/noname") {
            res(200, json!({ "login": "noname", "id": 7, "name": null }), &[])
        } else {
            res(404, json!({}), &[])
        }
    });
    let g = gr(fetch, Some(token(Some("tok"))), Some(accounts(&["me"], None)));
    assert_eq!(g.user(Some(&json!("@octo-cat"))).await, json!({ "ok": true, "login": "octo-cat", "name": "Octo Cat", "email": "42+octo-cat@users.noreply.github.com" }));
    assert_eq!(calls.lock().unwrap()[0].1.as_deref(), Some("Bearer tok"));
    g.user(Some(&json!("Octo-Cat"))).await;
    assert_eq!(calls.lock().unwrap().len(), 1, "cached, case-insensitive");
    assert_eq!(g.user(Some(&json!("noname"))).await["name"], "noname");
    let miss = g.user(Some(&json!("ghost"))).await;
    assert_eq!(miss["ok"], false);
    assert!(miss["error"].as_str().unwrap().contains("no GitHub user @ghost"));
    assert_eq!(g.user(Some(&json!("bad name"))).await["ok"], false);
}

// ───── Pull requests and checks ────────────────────────────────────────────────────
#[tokio::test]
async fn pulls_open_pull_requests_mapped_as_desktop_lists_them_forks_marked_cached_signed_out() {
    let pr = |number: i64, head: Value, draft: bool| {
        json!({ "number": number, "title": format!("PR {number}"), "user": { "login": "octo" }, "draft": draft, "created_at": "2026-10-01T10:00:00Z", "html_url": format!("https://github.com/o/r/pull/{number}"), "head": head, "base": { "ref": "main", "repo": { "full_name": "o/r" } } })
    };
    let body = json!([
        pr(5, json!({ "ref": "feature", "sha": "a".repeat(40), "repo": { "full_name": "O/R" } }), true),
        pr(4, json!({ "ref": "main", "sha": "b".repeat(40), "repo": { "full_name": "someone/r" } }), false),
        pr(3, json!({ "ref": "gone", "sha": "c".repeat(40), "repo": null }), false),
    ]);
    let (fetch, calls) = fake(move |_| res(200, body.clone(), &[]));
    let g = gr(fetch.clone(), Some(token(Some("tok"))), Some(accounts(&["me"], None)));
    let r = g.pulls(&json!({ "repo": "o/r" })).await;
    assert_eq!(r["ok"], true, "{r}");
    assert!(calls.lock().unwrap()[0].0.contains("/repos/o/r/pulls?state=open"));
    assert_eq!(calls.lock().unwrap()[0].1.as_deref(), Some("Bearer tok"));
    let rows: Vec<Value> = r["pulls"].as_array().unwrap().iter().map(|p| json!([p["number"], p["headRef"], p["fork"], p["draft"], p["author"]])).collect();
    assert_eq!(rows, vec![json!([5, "feature", false, true, "octo"]), json!([4, "main", true, false, "octo"]), json!([3, "gone", true, false, "octo"])]);
    let created = chrono::DateTime::parse_from_rfc3339("2026-10-01T10:00:00Z").unwrap().timestamp_millis();
    assert_eq!(r["pulls"][0]["created"], created);
    assert!(!r.to_string().contains("tok\""), "token never in the result");
    g.pulls(&json!({ "repo": "o/r" })).await;
    assert_eq!(calls.lock().unwrap().len(), 1, "cached");
    g.pulls(&json!({ "repo": "o/r", "force": true })).await;
    assert_eq!(calls.lock().unwrap().len(), 2, "Refresh asks again");
    assert_eq!(g.pulls(&json!({ "repo": "not a repo" })).await["ok"], false);
    let out = gr(fetch, Some(token(None)), Some(accounts(&[], None)));
    let s = out.pulls(&json!({ "repo": "o/r" })).await;
    assert_eq!((s["ok"].clone(), s["signedOut"].clone()), (json!(false), json!(true)));
    let nf = gr(fake(|_| res(404, json!({}), &[])).0, Some(token(Some("t"))), Some(accounts(&["me"], None)));
    assert!(nf.pulls(&json!({ "repo": "o/r" })).await["error"].as_str().unwrap().contains("did not find this repository"));
}

fn run(name: &str, status: &str, conclusion: Option<&str>, secs: i64) -> Value {
    let start = chrono::DateTime::parse_from_rfc3339("2026-10-01T10:00:00Z").unwrap();
    let end = (start + chrono::Duration::seconds(secs)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    json!({ "id": 1, "name": name, "status": status, "conclusion": conclusion, "started_at": "2026-10-01T10:00:00Z", "completed_at": end, "html_url": format!("https://x/{name}") })
}

#[test]
fn check_runs_and_legacy_statuses_combine_as_desktop_does() {
    assert_eq!(short_duration(90.0 * 1000.0), "1m 30s");
    assert_eq!(short_duration(3720.0 * 1000.0), "1h 2m");
    assert_eq!(short_duration(f64::NAN), "");
    assert_eq!(check_from_run(&run("build", "completed", Some("success"), 90))["description"], "Successful in 1m 30s");
    assert_eq!(check_from_run(&run("lint", "completed", Some("failure"), 45))["description"], "Failed after 45s");
    assert_eq!(check_from_run(&run("slow", "in_progress", None, 90))["description"], "In progress");
    assert_eq!(check_from_run(&run("skip", "completed", Some("skipped"), 90))["state"], "success");
    assert_eq!(check_from_run(&run("stop", "completed", Some("cancelled"), 90))["state"], "failure");
    assert_eq!(
        check_from_status(&json!({ "context": "ci/legacy", "state": "pending", "description": "", "target_url": "u" })),
        json!({ "name": "ci/legacy", "state": "pending", "conclusion": null, "description": "In progress", "url": "u", "app": "" })
    );
    assert_eq!(check_from_status(&json!({ "context": "x", "state": "error" }))["state"], "failure");

    let ok = check_from_run(&run("build", "completed", Some("success"), 90));
    let bad = check_from_run(&run("lint", "completed", Some("failure"), 90));
    let wait = check_from_run(&run("slow", "queued", None, 90));
    assert_eq!(combine_checks(&[]), json!({ "state": null, "title": "Checks Summary", "summary": "", "checks": [] }));
    assert_eq!(combine_checks(&[wait.clone()])["state"], "pending", "one check: its own state");
    let tri = |c: &Value| (c["state"].clone(), c["title"].clone(), c["summary"].clone());
    assert_eq!(tri(&combine_checks(&[ok.clone(), ok.clone()])), (json!("success"), json!("All checks have passed"), json!("2 successful checks")));
    assert_eq!(tri(&combine_checks(&[ok.clone(), wait.clone()])), (json!("pending"), json!("Some checks haven't completed yet"), json!("1 successful and 1 in progress checks")));
    let c = combine_checks(&[ok.clone(), bad.clone(), wait.clone()]);
    assert_eq!((c["state"].clone(), c["title"].clone()), (json!("failure"), json!("Some checks were not successful")));
    assert_eq!(c["checks"].as_array().unwrap().iter().map(|x| x["name"].as_str().unwrap()).collect::<Vec<_>>(), vec!["lint", "slow", "build"], "failures first, then pending");
    assert_eq!(combine_checks(&[bad.clone(), bad])["title"], "All checks have failed");
}

#[tokio::test]
async fn checks_both_endpoints_newest_run_per_name_cached_by_state() {
    let pending = Arc::new(Mutex::new(true));
    let p2 = pending.clone();
    let (fetch, calls) = fake(move |url| {
        let pending = *p2.lock().unwrap();
        if url.contains("/check-runs") {
            return res(200, json!({ "check_runs": [
                { "id": 1, "name": "build", "status": "completed", "conclusion": "failure" },
                { "id": 2, "name": "build", "status": if pending { "in_progress" } else { "completed" }, "conclusion": if pending { Value::Null } else { json!("success") }, "started_at": "2026-10-01T10:00:00Z", "completed_at": "2026-10-01T10:00:30Z" },
            ] }), &[]);
        }
        res(200, json!({ "state": "success", "statuses": [{ "context": "ci/legacy", "state": "success", "description": "Done", "target_url": "https://ci/1" }] }), &[])
    });
    let g = gr(fetch, Some(token(Some("tok"))), Some(accounts(&["me"], None)));
    let sha = "d".repeat(40);
    let n = || calls.lock().unwrap().len();
    let mut r = g.checks(&json!({ "repo": "o/r", "ref": sha })).await;
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(n(), 3);
    assert!(calls.lock().unwrap().iter().any(|c| c.0.ends_with(&format!("/repos/o/r/commits/{sha}/status?per_page=100"))));
    assert!(calls.lock().unwrap().iter().any(|c| c.0.contains(&format!("/repos/o/r/commits/{sha}/check-runs"))));
    let names: Vec<String> = r["checks"].as_array().unwrap().iter().map(|c| format!("{}:{}", c["name"].as_str().unwrap(), c["state"].as_str().unwrap())).collect();
    assert_eq!(names, vec!["build:pending", "ci/legacy:success"], "the re-run replaced the failed run");
    assert_eq!(r["state"], "pending");
    g.checks(&json!({ "repo": "o/r", "ref": sha })).await;
    g.checks(&json!({ "repo": "o/r", "ref": sha, "force": true })).await;
    assert_eq!(n(), 3, "cached: a forced ask within 15 s is served too");
    g.age_checks(&format!("o/r@{sha}"), 61 * 1000); // a pending result is a minute old
    *pending.lock().unwrap() = false;
    r = g.checks(&json!({ "repo": "o/r", "ref": sha })).await;
    assert_eq!(n(), 6);
    assert_eq!((r["state"].clone(), r["title"].clone()), (json!("success"), json!("All checks have passed")));
    g.age_checks(&format!("o/r@{sha}"), 61 * 1000); // a finished one is kept five minutes
    g.checks(&json!({ "repo": "o/r", "ref": sha })).await;
    assert_eq!(n(), 6);
    assert_eq!(g.checks(&json!({ "repo": "o/r", "ref": "main; rm" })).await["ok"], false);
}

#[tokio::test]
async fn checks_show_one_row_per_workflow_run_in_place_of_actions_jobs() {
    let gha = json!({ "slug": "github-actions", "name": "GitHub Actions" });
    let (fetch, calls) = fake(move |url| {
        if url.contains("/actions/runs") {
            return res(200, json!({ "workflow_runs": [
                { "id": 10, "workflow_id": 7, "event": "push", "name": "Release (Tauri)", "display_title": "update fix", "run_number": 21, "status": "completed", "conclusion": "failure", "html_url": "https://x/runs/10" },
                { "id": 11, "workflow_id": 7, "event": "push", "name": "Release (Tauri)", "display_title": "update fix", "run_number": 22, "status": "in_progress", "conclusion": null, "html_url": "https://x/runs/11" },
            ] }), &[]);
        }
        if url.contains("/check-runs") {
            return res(200, json!({ "check_runs": [
                { "id": 1, "name": "build", "status": "in_progress", "conclusion": null, "app": gha },
                { "id": 2, "name": "js-test", "status": "completed", "conclusion": "success", "app": gha },
                { "id": 3, "name": "codecov", "status": "completed", "conclusion": "success", "app": { "slug": "codecov", "name": "Codecov" } },
            ] }), &[]);
        }
        res(200, json!({ "state": "pending", "statuses": [] }), &[])
    });
    let g = gr(fetch, Some(token(Some("tok"))), Some(accounts(&["me"], None)));
    let sha = "e".repeat(40);
    let r = g.checks(&json!({ "repo": "o/r", "ref": sha })).await;
    assert_eq!(r["ok"], true, "{r}");
    assert!(calls.lock().unwrap().iter().any(|c| c.0.contains(&format!("/repos/o/r/actions/runs?head_sha={sha}"))));
    let rows: Vec<String> = r["checks"].as_array().unwrap().iter().map(|c| format!("{}|{}|{}|{}", c["name"].as_str().unwrap(), c["sub"].as_str().unwrap_or("-"), c["state"].as_str().unwrap(), c["url"].as_str().unwrap())).collect();
    assert_eq!(rows, vec!["update fix|Release (Tauri) #22|pending|https://x/runs/11", "codecov|-|success|"], "Actions jobs replaced by the newest run; other apps kept");
    assert_eq!(r["summary"], "1 successful and 1 in progress checks", "the header counts runs, not jobs");

    let t = check_from_workflow_run(&json!({ "name": "CI", "head_commit": { "message": "first line\n\nbody" }, "run_number": 3, "status": "queued" }));
    assert_eq!((t["name"].clone(), t["sub"].clone()), (json!("first line"), json!("CI #3")), "no display_title: the commit's first line");
}
// ─────────────────────────────────────────────────────────

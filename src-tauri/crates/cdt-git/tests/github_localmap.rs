// Port of test/github-localmap.test.js: GithubRepos.local_map, which GitHub repositories are cloned on this
// PC, read from throwaway folders with .git/config files. The JS test's fake Git becomes a real worktree
// (its .git is a file, so git itself is asked).
mod support;
use cdt_git::fetch::{Fetch, Response};
use cdt_git::github_repos::{GithubRepos, Opts};
use cdt_git::npath;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use support::*;

fn no_fetch() -> Fetch {
    Arc::new(|_| Box::pin(async { Err("no network in this test".to_string()) }))
}
fn repos() -> GithubRepos {
    GithubRepos::new(Opts { fetch: no_fetch(), list_accounts: None, get_token: None, git: Arc::new(git()) })
}
fn config_repo(root: &Tmp, name: &str, origin: Option<&str>) {
    let dir = root.join(name);
    std::fs::create_dir_all(npath::join(&dir, ".git")).unwrap();
    let cfg = match origin {
        Some(url) => format!("[core]\n\tbare = false\n[remote \"upstream\"]\n\turl = https://github.com/someone/fork.git\n[remote \"origin\"]\n\turl = {url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch \"main\"]\n\tremote = origin\n"),
        None => "[core]\n\tbare = false\n".to_string(),
    };
    std::fs::write(npath::join(&dir, ".git\\config"), cfg).unwrap();
}

#[tokio::test]
async fn local_map_known_repos_and_their_siblings_by_origin_url_https_and_ssh_lower_case_keys() {
    let f = Tmp::new("cas-localmap-");
    config_repo(&f, "myInsurAPI", Some("https://github.com/Bantu2U/myInsurAPI.git"));
    config_repo(&f, "advisorv2", Some("git@github.com:Bantu2U-Holdings/advisorv2.git"));
    std::fs::create_dir(f.join("notes")).unwrap(); // no .git: not a repository
    config_repo(&f, "gitlab", Some("https://gitlab.com/x/y.git")); // not GitHub
    config_repo(&f, "noOrigin", None); // a repository with no origin
    let r = repos().local_map(Some(&json!({ "paths": [f.join("myInsurAPI")] }))).await;
    assert_eq!(r["ok"], true);
    assert_eq!(r["map"], json!({ "bantu2u/myinsurapi": f.join("myInsurAPI"), "bantu2u-holdings/advisorv2": f.join("advisorv2") }));
}

#[tokio::test]
async fn local_map_clone_dir_sub_folders_count_a_worktree_asks_git_for_its_origin() {
    if !has_git() {
        return;
    }
    let f = Tmp::new("cas-localmap-");
    config_repo(&f, "a", Some("https://github.com/o/a"));
    // A worktree of a repository elsewhere: .git is a file, so git itself reads the shared config.
    let main = Tmp::new("cas-localmap-main-");
    init_repo(main.path());
    write(main.path(), "x.txt", "x\n");
    sh(main.path(), &["add", "-A"]);
    sh(main.path(), &["commit", "-qm", "x"]);
    sh(main.path(), &["remote", "add", "origin", "https://github.com/o/wt.git"]);
    sh(main.path(), &["worktree", "add", "-q", "-b", "wt", &f.join("wt")]);
    assert!(std::path::Path::new(&f.join("wt\\.git")).is_file());
    let r = repos().local_map(Some(&json!({ "cloneDir": f.path() }))).await;
    assert_eq!(r["map"], json!({ "o/a": f.join("a"), "o/wt": f.join("wt") }));
    sh(main.path(), &["worktree", "remove", "--force", &f.join("wt")]);
}

#[tokio::test]
async fn local_map_the_first_folder_found_keeps_a_repository_cloned_twice() {
    let f = Tmp::new("cas-localmap-");
    config_repo(&f, "one", Some("https://github.com/o/r.git"));
    config_repo(&f, "two", Some("https://github.com/O/R"));
    let r = repos().local_map(Some(&json!({ "paths": [f.join("one")] }))).await;
    let keys: Vec<&String> = r["map"].as_object().unwrap().keys().collect();
    assert_eq!(keys, vec!["o/r"]);
    assert!([json!(f.join("one")), json!(f.join("two"))].contains(&r["map"]["o/r"]));
}

#[tokio::test]
async fn local_map_nothing_junk_and_missing_folders_answer_an_empty_map() {
    let gr = repos();
    assert_eq!(gr.local_map(None).await, json!({ "ok": true, "map": {} }));
    assert_eq!(gr.local_map(Some(&json!({ "paths": "C:/not-a-list", "cloneDir": 42 }))).await, json!({ "ok": true, "map": {} }));
    let gone = npath::join(&npath::join(&std::env::temp_dir().to_string_lossy(), &format!("cas-localmap-gone-{}", std::process::id())), "repo");
    assert_eq!(gr.local_map(Some(&json!({ "paths": [gone, null, 7], "cloneDir": npath::dirname(&gone) }))).await, json!({ "ok": true, "map": {} }));
    assert_eq!(gr.local_map(Some(&Value::Null)).await["ok"], false, "main.js destructures {{ paths, cloneDir }}: null throws");
}

#[tokio::test]
async fn repos_the_menu_request_login_force_goes_to_list_login_force() {
    let calls = Arc::new(Mutex::new(0usize));
    let c = calls.clone();
    let fetch: Fetch = Arc::new(move |req| {
        let c = c.clone();
        Box::pin(async move {
            *c.lock().unwrap() += 1;
            Ok(if req.url.ends_with("/user") { Response::json_body(200, &json!({ "login": "me" })) } else { Response::json_body(200, &json!([])) })
        })
    });
    let gr = GithubRepos::new(Opts {
        fetch,
        list_accounts: None,
        get_token: Some(Arc::new(|_| Box::pin(async { Ok(Some("t".to_string())) }))),
        git: Arc::new(git()),
    });
    assert_eq!(gr.repos(&json!({ "login": "me" })).await["ok"], true);
    assert_eq!(*calls.lock().unwrap(), 2);
    gr.repos(&json!({ "login": "me" })).await;
    assert_eq!(*calls.lock().unwrap(), 2, "cached");
    gr.repos(&json!({ "login": "me", "force": 1 })).await;
    assert_eq!(*calls.lock().unwrap(), 4, "force: 1 is force: true");
    assert_eq!(gr.repos(&Value::Null).await["error"], "No GitHub account is signed in to Git Credential Manager on this PC.");
}

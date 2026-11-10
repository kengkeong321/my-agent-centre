// Port of test/git-rebase-pr.test.js. ───── Branch & pull requests ────────────────────────────────────────────────────
// Rebase current branch, and pull request preview and checkout.
mod support;
use cdt_git::git::PushOpts;
use cdt_git::npath;
use serde_json::{json, Value};
use support::*;

#[tokio::test]
async fn rebase_current_branch_refusals_a_pushed_branch_needs_force_conflicts_continue() {
    if !has_git() {
        return;
    }
    let r = remote_repo("cas-git-rebase-");
    let d = v(&r.dir);
    r.sh(&["switch", "-q", "-c", "feature", &r.sha("three")]);
    r.commit("f1.txt", "f1\n", None);
    r.commit("f2.txt", "f2\n", None);
    assert_eq!(r.g.rebase(&d, &json!({ "base": "feature" })).await["error"], "You are not able to rebase this branch onto itself.");
    assert_eq!(r.g.rebase(&d, &json!({ "base": "nope" })).await["ok"], false);
    let x = npath::join(&r.dir, "x.txt");
    write(&r.dir, "x.txt", "dirty\n");
    let mut o = r.g.rebase(&d, &json!({ "base": "main" })).await;
    assert_eq!(o["dirty"], true);
    assert_eq!(o["error"], "Unable to rebase when changes are present on your branch.");
    std::fs::remove_file(&x).unwrap();
    // Published: the rewrite needs force first.
    r.sh(&["push", "-q", "-u", "origin", "feature"]);
    // Pushed and dirty: the force question comes before the offer to stash, so nothing is stashed early.
    write(&r.dir, "x.txt", "dirty\n");
    o = r.g.rebase(&d, &json!({ "base": "main" })).await;
    assert_eq!((o["pushed"].clone(), o.get("dirty").is_some_and(|v| v == true)), (json!(true), false));
    o = r.g.rebase(&d, &json!({ "base": "main", "force": true })).await;
    assert_eq!(o["dirty"], true);
    std::fs::remove_file(&x).unwrap();
    o = r.g.rebase(&d, &json!({ "base": "main" })).await;
    assert_eq!(o["pushed"], true);
    o = r.g.rebase(&d, &json!({ "base": "main", "force": true })).await;
    assert_ok!(o);
    assert_eq!(o["upstreamSha"], r.head("origin/feature"));
    assert_eq!((s(&o, "branch"), s(&o, "base"), o["count"].clone(), o["rewrotePushed"].clone()), ("feature".into(), "main".into(), json!(2), json!(true)));
    assert_eq!(r.subjects(), vec!["f2.txt", "f1.txt", "five", "four", "three", "two", "one"]);
    let i = r.g.info(&d).await;
    assert_eq!((i["ahead"].clone(), i["behind"].clone()), (json!(4), json!(2)), "diverged from origin/feature: a force push follows");
    assert_ok!(r.g.push(&d, PushOpts { force: true, lease: Some(s(&o, "upstreamSha")), ..Default::default() }, None).await);
    o = r.g.rebase(&d, &json!({ "base": "main" })).await;
    assert_eq!(o["upToDate"], true);
    assert_eq!(o["error"], "feature is already up to date with main.");

    // A conflict: continue after resolving.
    r.sh(&["switch", "-q", "main"]);
    r.commit("f1.txt", "main f1\n", Some("main f1"));
    r.sh(&["switch", "-q", "feature"]);
    o = r.g.rebase(&d, &json!({ "base": "main", "force": true })).await;
    assert_eq!(o["conflict"], true, "{o}");
    assert_eq!(r.g.info(&d).await["state"], "rebase");
    write(&r.dir, "f1.txt", "both\n");
    assert_ok!(r.g.mark_resolved(&d, &json!(["f1.txt"])).await);
    o = r.g.continue_op(&d).await;
    assert_ok!(o);
    assert_eq!(r.subjects()[..3], ["f2.txt", "f1.txt", "main f1"]);
}

#[tokio::test]
async fn pull_request_preview_diff_and_checkout_of_same_repository_and_fork_pull_requests() {
    if !has_git() {
        return;
    }
    let r = remote_repo("cas-git-pr-");
    let d = v(&r.dir);
    r.sh(&["switch", "-q", "-c", "feature"]);
    r.commit("one.txt", "one\nmore\n", Some("edit one"));
    r.commit("new.txt", "new\n", Some("add new"));
    let p = r.g.pr_preview(&d, Some(&v("origin/main"))).await;
    assert_ok!(p);
    assert_eq!(p["commits"], 2);
    assert_eq!(p["mergeBase"], r.sha("five"));
    let mut files: Vec<String> = p["files"].as_array().unwrap().iter().map(|f| format!("{} {}", s(f, "status"), s(f, "path"))).collect();
    files.sort();
    assert_eq!(files, vec!["A new.txt", "M one.txt"]);
    assert_eq!((p["added"].clone(), p["removed"].clone()), (json!(2), json!(0)));
    let x = r.g.diff(&d, &json!({ "mode": "range", "base": p["mergeBase"], "sha": p["head"], "path": "one.txt", "status": "M" })).await;
    assert_eq!((s(&x, "original"), s(&x, "modified")), ("one\n".into(), "one\nmore\n".into()));
    assert_eq!(r.g.diff(&d, &json!({ "mode": "range", "base": "HEAD~1; rm", "sha": p["head"], "path": "one.txt" })).await["ok"], false);

    // The remote gets a branch of its own and a fork's pull request (refs/pull/9/head), as GitHub keeps them.
    r.sh(&["push", "-q", "origin", "feature:topic"]);
    r.sh(&["push", "-q", "origin", &format!("{}:refs/pull/9/head", r.sha("two"))]);
    r.sh(&["switch", "-q", "main"]);
    let mut o = r.g.checkout_pr(&d, &json!({ "number": 4, "headRef": "topic", "fork": false })).await;
    assert_ok!(o);
    assert_eq!(o["branch"], "topic");
    assert_eq!(r.sh(&["branch", "--show-current"]).trim(), "topic");
    assert_eq!(r.sh(&["rev-parse", "--abbrev-ref", "topic@{u}"]).trim(), "origin/topic", "tracks the remote branch");
    o = r.g.checkout_pr(&d, &json!({ "number": 9, "headRef": "main", "fork": true })).await;
    assert_ok!(o);
    assert_eq!(o["branch"], "pr/9");
    assert_eq!(r.head("HEAD"), r.sha("two"));
    // Again from elsewhere: the existing pr/9 is switched to.
    r.sh(&["switch", "-q", "main"]);
    o = r.g.checkout_pr(&d, &json!({ "number": 9, "fork": true })).await;
    assert_ok!(o);
    assert_eq!(r.sh(&["branch", "--show-current"]).trim(), "pr/9");
    assert_eq!(r.g.checkout_pr(&d, &json!({ "number": "x" })).await["ok"], false);
    let _ = Value::Null;
}
// ─────────────────────────────────────────────────────────

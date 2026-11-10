// Port of test/git-branch.test.js. ───── Branch & pull requests ────────────────────────────────────────────────────
// Refspecs, default branch, compare, squash and merge.
mod support;
use cdt_git::git::pr_fetch_spec;
use serde_json::{json, Value};
use support::*;

#[test]
fn pull_request_checkout_refspecs_as_github_desktop_fetches_them() {
    assert_eq!(
        pr_fetch_spec(&json!({ "number": 12, "headRef": "feature/x", "fork": false }), "origin"),
        json!({ "refspec": "+refs/heads/feature/x:refs/remotes/origin/feature/x", "branch": "feature/x", "start": "origin/feature/x", "track": true })
    );
    assert_eq!(pr_fetch_spec(&json!({ "number": 7, "headRef": "main", "fork": true }), "origin"), json!({ "refspec": "refs/pull/7/head", "branch": "pr/7", "start": "FETCH_HEAD", "track": false }));
    assert_eq!(pr_fetch_spec(&json!({ "number": 8, "headRef": "", "fork": false }), "origin")["branch"], "pr/8", "no head branch (its fork is gone): pull/<n>/head");
    assert!(pr_fetch_spec(&json!({ "number": 0 }), "origin").get("error").is_some());
    assert!(pr_fetch_spec(&json!({ "number": 3, "headRef": "--upload-pack=x" }), "origin").get("error").is_some());
    assert!(pr_fetch_spec(&json!({ "number": 3, "headRef": "a..b" }), "origin").get("error").is_some());
    assert!(pr_fetch_spec(&json!({ "number": 3, "headRef": "a b" }), "origin").get("error").is_some());
}

#[tokio::test]
async fn default_branch_from_origin_head_else_main_or_master() {
    if !has_git() {
        return;
    }
    let r = remote_repo("cas-git-default-");
    let d = v(&r.dir);
    let mut b = r.g.default_branch(&d).await;
    assert_eq!((s(&b, "name"), s(&b, "ref")), ("main".into(), "origin/main".into()), "no origin/HEAD yet: origin/main");
    r.sh(&["branch", "trunk"]);
    r.sh(&["push", "-q", "origin", "trunk"]);
    r.sh(&["remote", "set-head", "origin", "trunk"]);
    b = r.g.default_branch(&d).await;
    assert_eq!((s(&b, "name"), s(&b, "ref"), s(&b, "remote")), ("trunk".into(), "origin/trunk".into(), "origin".into()), "origin/HEAD wins");
    r.sh(&["remote", "remove", "origin"]);
    b = r.g.default_branch(&d).await;
    assert_eq!((s(&b, "name"), s(&b, "ref")), ("main".into(), "main".into()), "no remote: the local main");
}

#[tokio::test]
async fn compare_ahead_behind_and_the_merge_tree_preview() {
    if !has_git() {
        return;
    }
    let r = remote_repo("cas-git-compare-");
    let d = v(&r.dir);
    r.sh(&["switch", "-q", "-c", "feature", &r.sha("three")]);
    let f1 = r.commit("f1.txt", "f1\n", None);
    r.commit("f2.txt", "f2\n", None);
    let summaries = |x: &Value| x.as_array().unwrap().iter().map(|c| s(c, "summary")).collect::<Vec<_>>();
    let mut c = r.g.compare(&d, Some(&v("main")), &Value::Null).await;
    assert_ok!(c);
    assert_eq!((c["aheadCount"].clone(), c["behindCount"].clone()), (json!(2), json!(2)));
    assert_eq!(summaries(&c["ahead"]), vec!["f2.txt", "f1.txt"]);
    assert_eq!(summaries(&c["behind"]), vec!["five", "four"]);
    c = r.g.compare(&d, Some(&v("main")), &json!({ "limit": 0 })).await;
    assert_eq!((c["aheadCount"].clone(), c["behindCount"].clone(), c["ahead"].as_array().unwrap().len()), (json!(2), json!(2), 0), "limit 0: counts only");
    assert_eq!(r.g.compare(&d, Some(&v("nope")), &Value::Null).await["ok"], false);
    assert_eq!(r.g.compare(&d, Some(&v("--all")), &Value::Null).await["ok"], false);

    let mut p = r.g.merge_preview(&d, Some(&v("main"))).await;
    assert_eq!((s(&p, "kind"), p["commits"].clone()), ("clean".into(), json!(2)));
    // main changes three.txt one way, feature another: a conflict, found without touching the tree.
    r.sh(&["switch", "-q", "main"]);
    r.commit("three.txt", "main side\n", Some("main three"));
    r.sh(&["switch", "-q", "feature"]);
    r.commit("three.txt", "feature side\n", Some("feature three"));
    p = r.g.merge_preview(&d, Some(&v("main"))).await;
    assert_eq!(p["kind"], "conflicts");
    assert_eq!(p["files"], json!(["three.txt"]));
    assert_eq!(p["conflicts"], 1);
    assert_eq!(r.g.info(&d).await["files"].as_array().unwrap().len(), 0, "the preview wrote nothing to the working tree");
    p = r.g.merge_preview(&d, Some(&v(&f1))).await;
    assert_eq!(p["kind"], "upToDate");
    // Unrelated histories.
    r.sh(&["switch", "-q", "--orphan", "island"]);
    r.commit("i.txt", "i\n", None);
    p = r.g.merge_preview(&d, Some(&v("main"))).await;
    assert_eq!(p["kind"], "invalid");
}

#[tokio::test]
async fn squash_and_merge_stages_the_branch_for_one_commit_abort_goes_back() {
    if !has_git() {
        return;
    }
    let r = remote_repo("cas-git-squashmerge-");
    let d = v(&r.dir);
    r.sh(&["switch", "-q", "-c", "feature"]);
    r.commit("a.txt", "a\n", None);
    r.commit("b.txt", "b\n", None);
    r.sh(&["switch", "-q", "main"]);
    write(&r.dir, "dirty.txt", "x\n");
    let mut x = r.g.squash_merge(&d, &v("feature")).await;
    assert_eq!(x["dirty"], true, "a dirty tree is refused");
    std::fs::remove_file(cdt_git::npath::join(&r.dir, "dirty.txt")).unwrap();
    x = r.g.squash_merge(&d, &v("feature")).await;
    assert_ok!(x);
    assert!(s(&x, "message").starts_with("Squashed commit of the following:"));
    let mut i = r.g.info(&d).await;
    assert_eq!(i["squash"], true);
    assert_eq!(i["state"], Value::Null);
    assert!(s(&i, "mergeMsg").contains("a.txt"));
    let mut files: Vec<String> = i["files"].as_array().unwrap().iter().map(|f| s(f, "path")).collect();
    files.sort();
    assert_eq!(files, vec!["a.txt", "b.txt"]);
    // Abort: everything back, SQUASH_MSG gone.
    assert_ok!(r.g.abort(&d).await);
    i = r.g.info(&d).await;
    assert_eq!((i["squash"].clone(), i["files"].as_array().unwrap().len()), (json!(false), 0));
    assert!(!exists(&r.dir, "a.txt"));
    // Again, committed through the commit box: one commit, no merge parent, SQUASH_MSG gone.
    x = r.g.squash_merge(&d, &v("feature")).await;
    assert_ok!(x);
    i = r.g.info(&d).await;
    let paths: Vec<Value> = i["files"].as_array().unwrap().iter().map(|f| f["path"].clone()).collect();
    x = r.g.commit(&d, &json!({ "summary": "Feature, squashed", "paths": paths })).await;
    assert_ok!(x);
    assert_eq!(r.sh(&["rev-list", "--parents", "-n", "1", "HEAD"]).trim().split(' ').count(), 2, "one parent");
    assert_eq!(r.g.info(&d).await["squash"], false);
    x = r.g.squash_merge(&d, &v("feature")).await;
    assert_ok!(x);
    assert_eq!(x["upToDate"], true, "nothing left to bring in");
    assert_eq!(r.g.info(&d).await["squash"], false);
    // Conflicts stop it with the files conflicted and no merge in progress; abort cleans up.
    r.sh(&["switch", "-q", "feature"]);
    r.commit("one.txt", "feature one\n", None);
    r.sh(&["switch", "-q", "main"]);
    r.commit("one.txt", "main one\n", None);
    x = r.g.squash_merge(&d, &v("feature")).await;
    assert_eq!(x["conflict"], true);
    i = r.g.info(&d).await;
    assert_eq!((i["squash"].clone(), i["conflicted"].clone(), i["state"].clone()), (json!(true), json!(1), Value::Null));
    assert_ok!(r.g.abort(&d).await);
    i = r.g.info(&d).await;
    assert_eq!((i["squash"].clone(), i["files"].as_array().unwrap().len()), (json!(false), 0));
    assert_eq!(read(&r.dir, "one.txt"), "main one\n");
}
// ─────────────────────────────────────────────────────────

// Port of test/git-history-pick.test.js. History operations, part 2: reset, cherry-pick, and a squash
// stopped on a conflict.
mod support;
use cdt_git::npath;
use serde_json::{json, Value};
use support::*;

#[tokio::test]
async fn reset_to_commit_keeps_the_changes_checkout_commit_detaches() {
    if !has_git() {
        return;
    }
    let h = history_repo("cas-git-reset-");
    let d = v(&h.dir);
    let mut r = h.g.reset_to(&d, &v(&h.sha("three"))).await;
    assert_ok!(r);
    assert_eq!(h.subjects(), vec!["three", "two", "one"]);
    let i = h.g.info(&d).await;
    let mut files: Vec<String> = i["files"].as_array().unwrap().iter().map(|f| s(f, "path")).collect();
    files.sort();
    assert_eq!(files, vec!["five.txt", "four.txt"], "four and five are uncommitted changes now");
    assert_eq!(h.g.reset_to(&d, &v("nothing")).await["ok"], false);
    h.sh(&["add", "-A"]);
    h.sh(&["commit", "-qm", "again"]);
    r = h.g.checkout(&d, &v(&h.sha("two")), &json!({ "detach": true })).await;
    assert_ok!(r);
    let x = h.g.info(&d).await;
    assert_eq!(x["detached"], true);
    assert_eq!(x["oid"], h.sha("two"));
    assert_ok!(h.g.checkout(&d, &v("main"), &Value::Null).await);
}

#[tokio::test]
async fn cherry_pick_onto_another_branch_its_undo_and_a_conflict_continued_or_aborted() {
    if !has_git() {
        return;
    }
    let h = history_repo("cas-git-pick-");
    let d = v(&h.dir);
    h.sh(&["branch", "feature", &h.sha("one")]);
    // Two commits, oldest first, copied to feature: Desktop switches there and stays.
    let mut r = h.g.cherry_pick(&d, &json!({ "shas": [h.sha("three"), h.sha("four")], "branch": "feature" })).await;
    assert_ok!(r);
    assert_eq!((s(&r, "from"), s(&r, "to"), s(&r, "undo"), r["count"].clone()), ("main".into(), "feature".into(), h.sha("one"), json!(2)));
    assert_eq!(h.sh(&["branch", "--show-current"]).trim(), "feature");
    assert_eq!(h.subjects(), vec!["four", "three", "one"]);
    // Undo: feature back to its old tip, and back to main.
    r = h.g.undo_rewrite(&d, &json!({ "branch": "feature", "sha": h.sha("one"), "back": "main" })).await;
    assert_ok!(r);
    assert_eq!(h.head("feature"), h.sha("one"));
    assert_eq!(h.sh(&["branch", "--show-current"]).trim(), "main");
    assert_eq!(h.g.cherry_pick(&d, &json!({ "shas": [h.sha("two")], "branch": "main" })).await["ok"], false, "not onto the current branch");
    assert_eq!(h.g.cherry_pick(&d, &json!({ "shas": [h.sha("two")], "branch": "nope" })).await["ok"], false);

    // A conflict: feature changes two.txt differently.
    h.sh(&["switch", "-q", "feature"]);
    write(&h.dir, "two.txt", "other\n");
    h.sh(&["add", "-A"]);
    h.sh(&["commit", "-qm", "clash"]);
    h.sh(&["switch", "-q", "main"]);
    write(&h.dir, "x.txt", "dirty\n");
    r = h.g.cherry_pick(&d, &json!({ "shas": [h.sha("two")], "branch": "feature" })).await;
    assert_eq!(r["dirty"], true);
    assert_eq!(r["error"], "Unable to cherry-pick when changes are present on your branch.");
    std::fs::remove_file(npath::join(&h.dir, "x.txt")).unwrap();
    r = h.g.cherry_pick(&d, &json!({ "shas": [h.sha("two"), h.sha("three")], "branch": "feature" })).await;
    assert_eq!(r["ok"], false);
    assert_eq!(r["conflict"], true);
    assert_eq!((s(&r, "from"), s(&r, "to")), ("main".into(), "feature".into()));
    let mut i = h.g.info(&d).await;
    assert_eq!(i["state"], "cherry-pick");
    assert_eq!(i["conflicted"], 1);
    assert_eq!(h.g.continue_op(&d).await["ok"], false, "conflicts left");
    write(&h.dir, "two.txt", "two\nother\n");
    assert_ok!(h.g.mark_resolved(&d, &json!(["two.txt"])).await);
    r = h.g.continue_op(&d).await;
    assert_ok!(r);
    assert_eq!(r["done"], true);
    i = h.g.info(&d).await;
    assert_eq!(i["state"], Value::Null);
    assert_eq!(h.sh(&["log", "--format=%s", "-3"]).trim().split('\n').collect::<Vec<_>>(), vec!["three", "two", "clash"]);

    // The same conflict, aborted: feature is as it was.
    let tip = h.head("feature");
    h.sh(&["switch", "-q", "main"]);
    h.sh(&["switch", "-q", "-c", "side", &h.sha("one")]);
    write(&h.dir, "two.txt", "side\n");
    h.sh(&["add", "-A"]);
    h.sh(&["commit", "-qm", "side clash"]);
    h.sh(&["switch", "-q", "main"]);
    r = h.g.cherry_pick(&d, &json!({ "shas": [h.sha("two")], "branch": "side" })).await;
    assert_eq!(r["conflict"], true);
    assert_ok!(h.g.abort(&d).await);
    assert_eq!(h.g.info(&d).await["state"], Value::Null);
    assert_eq!(h.head("feature"), tip);
}

#[tokio::test]
async fn a_squash_that_stops_on_a_conflict_continues_with_its_own_message() {
    if !has_git() {
        return;
    }
    let h = history_repo("cas-git-squash-conflict-");
    let d = v(&h.dir);
    write(&h.dir, "one.txt", "one\nsix\n");
    h.sh(&["commit", "-qam", "six"]);
    write(&h.dir, "one.txt", "one\nsix\nseven\n");
    h.sh(&["commit", "-qam", "seven"]);
    let seven = h.head("HEAD");
    // seven moved onto two needs six's line first: a conflict.
    let mut r = h.g.squash(&d, &json!({ "shas": [seven], "onto": h.sha("two"), "summary": "two and seven" })).await;
    assert_eq!(r["ok"], false);
    assert_eq!(r["conflict"], true);
    assert_eq!(h.g.info(&d).await["state"], "rebase");
    write(&h.dir, "one.txt", "one\nseven\n");
    assert_ok!(h.g.mark_resolved(&d, &json!(["one.txt"])).await);
    r = h.g.continue_op(&d).await;
    if r["ok"] == false && r["conflict"] == true {
        // six on top of the squash conflicts in turn
        write(&h.dir, "one.txt", "one\nsix\nseven\n");
        assert_ok!(h.g.mark_resolved(&d, &json!(["one.txt"])).await);
        r = h.g.continue_op(&d).await;
    }
    assert_ok!(r);
    assert_eq!(h.subjects(), vec!["six", "five", "four", "three", "two and seven", "one"]);
    assert_eq!(read(&h.dir, "one.txt"), "one\nsix\nseven\n");
}

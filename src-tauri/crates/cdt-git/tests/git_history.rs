// Port of test/git-history.test.js. History operations (GitHub Desktop's squash / reorder / cherry-pick,
// reset, tags), part 1: todo lists, reorder and squash with their undo, and rewriting pushed commits.
mod support;
use cdt_git::git::{reorder_todo, squash_todo, PushOpts, TodoCommit};
use cdt_git::npath;
use serde_json::{json, Value};
use support::*;

#[test]
fn squash_and_reorder_todo_lists_as_github_desktop_writes_them() {
    let cs: Vec<TodoCommit> = ["A", "B", "C", "D", "E"].iter().map(|s| TodoCommit { sha: s.to_string(), summary: format!("s{s}") }).collect();
    let order = |todo: String| todo.trim().split('\n').map(|l| l.split(' ').take(2).collect::<Vec<_>>().join(" ")).collect::<Vec<_>>();
    let ss = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<String>>();
    // Desktop's own example (reorder.ts): A and E moved before C → B, A, E, C, D.
    assert_eq!(order(reorder_todo(&cs, &ss(&["A", "E"]), Some("C")).unwrap()), vec!["pick B", "pick A", "pick E", "pick C", "pick D"]);
    assert_eq!(order(reorder_todo(&cs, &ss(&["B"]), None).unwrap()), vec!["pick A", "pick C", "pick D", "pick E", "pick B"]);
    assert_eq!(reorder_todo(&cs, &ss(&["A"]), Some("C")).unwrap().split('\n').next().unwrap(), "pick B sB");
    assert!(reorder_todo(&cs, &ss(&["A"]), Some("Z")).unwrap_err().contains("not on this branch"));
    assert!(reorder_todo(&cs, &ss(&["C"]), Some("C")).unwrap_err().contains("itself"));
    // Squash: older commits move up to just after onto; newer ones squash in place.
    assert_eq!(order(squash_todo(&cs, &ss(&["A", "D"]), "C").unwrap()), vec!["pick B", "pick C", "squash A", "squash D", "pick E"]);
    assert_eq!(order(squash_todo(&cs, &ss(&["E"]), "B").unwrap()), vec!["pick A", "pick B", "squash E", "pick C", "pick D"]);
    assert!(squash_todo(&cs, &ss(&["C"]), "C").unwrap_err().contains("itself"));
    assert!(squash_todo(&cs, &ss(&["A"]), "Z").unwrap_err().contains("not on this branch"));
}

#[tokio::test]
async fn reorder_squash_and_their_undo() {
    if !has_git() {
        return;
    }
    let h = history_repo("cas-git-rewrite-");
    let d = v(&h.dir);
    // Reorder: five moved to just below three (before three in the replay).
    let mut r = h.g.reorder(&d, &json!({ "shas": [h.sha("five")], "before": h.sha("three") })).await;
    assert_ok!(r);
    assert_eq!(h.subjects(), vec!["four", "three", "five", "two", "one"]);
    assert_eq!(r["undo"], h.sha("five"));
    assert_eq!(r["branch"], "main");
    assert_eq!(r["rewrotePushed"], false);
    for n in ["one", "two", "three", "four", "five"] {
        assert!(exists(&h.dir, &format!("{n}.txt")));
    }
    // Nothing would move: no rebase at all.
    let head = h.head("HEAD");
    r = h.g.reorder(&d, &json!({ "shas": [h.head("HEAD~1")], "before": head })).await;
    assert!(ok(&r) && r["noop"] == true, "{r}");
    // Undo puts the branch back where it was.
    r = h.g.undo_rewrite(&d, &json!({ "branch": "main", "sha": h.sha("five"), "head": head })).await;
    assert_ok!(r);
    assert_eq!(h.subjects(), vec!["five", "four", "three", "two", "one"]);

    // Squash four and two onto three, with a new message and a co-author.
    r = h.g.squash(&d, &json!({ "shas": [h.sha("four"), h.sha("two")], "onto": h.sha("three"), "summary": "three+", "description": "all in one", "coAuthors": ["Ann <ann@example.com>"] })).await;
    assert_ok!(r);
    assert_eq!(r["count"], 3);
    assert_eq!(h.subjects(), vec!["five", "three+", "one"]);
    assert_eq!(h.sh(&["log", "-1", "--format=%B", "HEAD~1"]).trim(), "three+\n\nall in one\n\nCo-authored-by: Ann <ann@example.com>");
    let mut names: Vec<String> = h.sh(&["show", "--name-only", "--format=", "HEAD~1"]).trim().split('\n').map(str::to_string).collect();
    names.sort();
    assert_eq!(names, vec!["four.txt", "three.txt", "two.txt"]);
    let gd = h.sh(&["rev-parse", "--absolute-git-dir"]).trim().to_string();
    assert!(!std::path::Path::new(&npath::join(&npath::resolve(&gd), "cas-rewrite")).exists(), "the todo and message are cleaned up");
    // Squashing onto the first commit rebases from the root.
    let now: Vec<String> = h.sh(&["log", "--format=%H"]).trim().split('\n').map(str::to_string).collect();
    r = h.g.squash(&d, &json!({ "shas": [now[1]], "onto": now[2], "summary": "root" })).await;
    assert_ok!(r);
    assert_eq!(h.subjects(), vec!["five", "root"]);

    // Refused like Desktop: changes in the working tree, no summary, a commit squashed onto itself.
    write(&h.dir, "loose.txt", "x\n");
    let top = h.head("HEAD");
    r = h.g.squash(&d, &json!({ "shas": [top], "onto": h.head("HEAD~1"), "summary": "x" })).await;
    assert_eq!(r["ok"], false);
    assert_eq!(r["dirty"], true);
    assert_eq!(r["error"], "Unable to squash when changes are present on your branch.");
    r = h.g.reorder(&d, &json!({ "shas": [top], "before": null })).await;
    assert_eq!(r["error"], "Unable to reorder when changes are present on your branch.");
    r = h.g.undo_rewrite(&d, &json!({ "branch": "main", "sha": h.sha("five") })).await;
    assert_eq!(r["ok"], false, "undo would lose the working tree");
    std::fs::remove_file(npath::join(&h.dir, "loose.txt")).unwrap();
    assert_eq!(h.g.squash(&d, &json!({ "shas": [top], "onto": top, "summary": "x" })).await["ok"], false);
    assert_eq!(h.g.squash(&d, &json!({ "shas": [top], "onto": h.head("HEAD~1"), "summary": " " })).await["error"], "Enter a summary.");
}

#[tokio::test]
async fn rewriting_pushed_commits_needs_force_push_carries_tags() {
    if !has_git() {
        return;
    }
    let h = history_repo("cas-git-pushed-");
    let d = v(&h.dir);
    let remote_t = Tmp::new("cas-git-bare-");
    let remote = remote_t.path().to_string();
    sh(&remote, &["init", "-q", "--bare"]);
    h.sh(&["remote", "add", "origin", &remote]);
    h.sh(&["push", "-q", "-u", "origin", "main"]);
    let mut r = h.g.squash(&d, &json!({ "shas": [h.sha("five")], "onto": h.sha("four"), "summary": "merged" })).await;
    assert_eq!(r["ok"], false);
    assert_eq!(r["pushed"], true);
    assert_eq!(h.subjects()[0], "five", "nothing changed");
    r = h.g.squash(&d, &json!({ "shas": [h.sha("five")], "onto": h.sha("four"), "summary": "merged", "force": true })).await;
    assert_ok!(r);
    assert_eq!(r["rewrotePushed"], true);
    assert_eq!(r["upstreamSha"], h.sha("five"), "the lease: where origin/main was when the history was rewritten");
    let lease = s(&r, "upstreamSha");
    // A plain push is rejected; a force push with no lease sha is refused (never a bare --force-with-lease).
    r = h.g.push(&d, PushOpts::default(), None).await;
    assert_eq!(r["ok"], false);
    r = h.g.push(&d, PushOpts { force: true, ..Default::default() }, None).await;
    assert_eq!(r["ok"], false);
    assert!(s(&r, "error").contains("needs the commit the remote branch was at"));
    // Someone else pushes, and a Fetch moves origin/main: a bare lease would now pass, the recorded sha does not.
    {
        let other_t = Tmp::new("cas-git-other-");
        let other = other_t.path().to_string();
        sh(&std::env::temp_dir().to_string_lossy(), &["clone", "-q", "-b", "main", &remote, &other]);
        write(&other, "theirs.txt", "theirs\n");
        sh(&other, &["add", "-A"]);
        sh(&other, &["-c", "user.name=Other", "-c", "user.email=o@x", "commit", "-qm", "theirs"]);
        sh(&other, &["push", "-q", "origin", "main"]);
    }
    h.sh(&["fetch", "-q", "origin"]);
    r = h.g.push(&d, PushOpts { force: true, lease: Some(lease), ..Default::default() }, None).await;
    assert_eq!(r["ok"], false);
    assert_eq!(r["rejected"], true);
    // Leasing against what the remote is now (after looking at their commit) goes through.
    r = h.g.push(&d, PushOpts { force: true, lease: Some(h.head("origin/main")), ..Default::default() }, None).await;
    assert_ok!(r);
    // Tags: annotated, shown in the log's refs, pushed when named, deleted locally.
    assert_eq!(h.g.create_tag(&d, &v("bad name"), &v(&h.sha("one"))).await["ok"], false);
    r = h.g.create_tag(&d, &v("v1.0"), &v(&h.sha("one"))).await;
    assert_ok!(r);
    assert_eq!(h.sh(&["cat-file", "-t", "v1.0"]).trim(), "tag");
    assert_eq!(h.g.create_tag(&d, &v("v1.0"), &v(&h.sha("two"))).await["error"], "A tag named v1.0 already exists.");
    let log = h.g.log(&d, &json!({})).await;
    let c = log["commits"].as_array().unwrap().iter().find(|c| c["sha"] == h.sha("one")).unwrap().clone();
    assert!(c["refs"].as_array().unwrap().contains(&json!("tag: v1.0")));
    r = h.g.push(&d, PushOpts { tags: vec!["v1.0".into(), "--bad".into()], ..Default::default() }, None).await;
    assert_ok!(r);
    assert_eq!(r["tags"], json!(["v1.0"]));
    assert!(sh(&h.dir, &["ls-remote", "--tags", &remote]).contains("refs/tags/v1.0"));
    assert_ok!(h.g.delete_tag(&d, &v("v1.0")).await);
    assert_eq!(h.sh(&["tag", "-l"]).trim(), "");
    let _ = Value::Null;
}

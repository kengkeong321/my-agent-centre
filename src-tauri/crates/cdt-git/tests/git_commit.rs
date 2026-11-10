// Port of test/git-commit.test.js: pull many, and what a commit stages (gitignored folders, selected lines, images).
mod support;
use base64::Engine as _;
use cdt_git::npath;
use serde_json::{json, Map, Value};
use std::process::Command;
use support::*;

#[tokio::test]
async fn pull_many_fast_forwards_clean_clones_and_skips_the_rest() {
    if !has_git() {
        return;
    }
    let root_t = Tmp::new("cas-git-pullmany-");
    let root = root_t.path().to_string();
    let g = git();
    let at = |d: &str, a: &[&str]| {
        let mut full = vec!["-c", "user.name=Test", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"];
        full.extend(a);
        sh(d, &full)
    };
    let p = |n: &str| npath::join(&root, n);
    let real = |n: &str| npath::realpath(&p(n)).unwrap().to_lowercase();
    let commit = |d: &str, n: &str, t: &str| {
        write(d, n, t);
        at(d, &["add", "-A"]);
        at(d, &["commit", "-qm", t]);
    };
    sh(&root, &["init", "--bare", "-q", "-b", "main", &p("origin.git")]);
    std::fs::create_dir(p("seed")).unwrap();
    at(&p("seed"), &["init", "-q", "-b", "main"]);
    commit(&p("seed"), "a.txt", "one\n");
    at(&p("seed"), &["remote", "add", "origin", &p("origin.git")]);
    at(&p("seed"), &["push", "-q", "-u", "origin", "main"]);
    for n in ["ff", "dirty", "diverged", "branch"] {
        sh(&root, &["clone", "-q", &p("origin.git"), &p(n)]);
    }
    at(&p("branch"), &["switch", "-qc", "local-only"]);
    commit(&p("seed"), "b.txt", "two\n");
    commit(&p("seed"), "c.txt", "three\n");
    at(&p("seed"), &["push", "-q"]);
    sh(&root, &["clone", "-q", &p("origin.git"), &p("current")]);
    write(&p("dirty"), "a.txt", "changed\n");
    commit(&p("diverged"), "d.txt", "mine\n");
    std::fs::create_dir(p("plain")).unwrap();

    let r = g.pull_many(&json!([p("ff"), p("ff"), p("dirty"), p("current"), p("branch"), p("diverged"), p("plain")]), &Value::Null).await;
    assert_ok!(r);
    assert_eq!(r["failed"], json!([]));
    assert_eq!(r["canceled"], false);
    assert_eq!(r["pulled"].as_array().unwrap().iter().map(|x| (s(x, "repo").to_lowercase(), x["commits"].clone())).collect::<Vec<_>>(), vec![(real("ff"), json!(2))]);
    assert_eq!(read(&p("ff"), "c.txt").trim(), "three");
    let reasons: Map<String, Value> = r["skipped"].as_array().unwrap().iter().map(|x| (npath::realpath(&s(x, "repo")).unwrap().to_lowercase(), x["reason"].clone())).collect();
    let mut want = Map::new();
    for (n, why) in [("dirty", "uncommitted changes"), ("current", "up to date"), ("branch", "no upstream"), ("diverged", "diverged"), ("plain", "not a repository")] {
        want.insert(real(n), json!(why));
    }
    assert_eq!(Value::Object(reasons), Value::Object(want));
    assert_eq!(read(&p("dirty"), "a.txt"), "changed\n");
    assert!(!exists(&p("diverged"), "c.txt"));

    // aheadBehind also reports uncommitted changes (the repository menu's blue dot), upstream or not.
    write(&p("branch"), "new.txt", "untracked\n");
    write(&p("current"), "ignored.txt", "x\n");
    write(&p("current"), ".git/info/exclude", "ignored.txt\n");
    // ...and a stash (the menu's orange dot), with the stashed change gone from the working tree.
    write(&p("ff"), "stashed.txt", "stashed\n");
    at(&p("ff"), &["stash", "push", "-q", "--include-untracked"]);
    let ab = g.ahead_behind(&json!([p("dirty"), p("current"), p("branch"), p("diverged"), p("ff"), p("plain")])).await;
    assert_ok!(ab);
    let mut want = Map::new();
    let e = |b: i64, a: i64, c: bool, st: bool| json!({ "behind": b, "ahead": a, "changed": c, "stashed": st });
    want.insert(p("dirty"), e(0, 0, true, false)); // skipped before its fetch, so not behind yet
    want.insert(p("current"), e(0, 0, false, false)); // an ignored file is not a change
    want.insert(p("branch"), e(0, 0, true, false)); // no upstream, but an untracked file
    want.insert(p("diverged"), e(2, 1, false, false));
    want.insert(p("ff"), e(0, 0, false, true));
    assert_eq!(ab["map"], Value::Object(want));
}

#[tokio::test]
async fn tracked_files_under_a_gitignored_folder_are_left_out_of_the_commit_unstaged() {
    if !has_git() {
        return;
    }
    let t = Tmp::new("cas-git-ignored-");
    let dir = t.path().to_string();
    let d = v(&dir);
    let g = git();
    let sh = |a: &[&str]| support::sh(&dir, a);
    let w = |n: &str, t: &str| write(&dir, n, t);
    init_repo(&dir);
    // As Flutter's macos/Flutter/ephemeral: tracked, and its folder ignored by a nested .gitignore.
    w("macos/.gitignore", "**/Flutter/ephemeral/\n");
    w("macos/Flutter/ephemeral/gen.xcconfig", "g1\n");
    w("a.txt", "a1\n");
    sh(&["add", "-f", "-A"]);
    sh(&["commit", "-qm", "base"]);
    w("macos/Flutter/ephemeral/gen.xcconfig", "g2\n");
    w("a.txt", "a2\n");
    w("b.txt", "b\n");
    let eph = "macos/Flutter/ephemeral/gen.xcconfig";

    let mut r = g.commit(&d, &json!({ "summary": "Skip ignored", "paths": ["a.txt", "b.txt", eph] })).await;
    assert_ok!(r);
    assert_eq!(r["skipped"], json!([eph]));
    assert_eq!(sh(&["show", "HEAD:a.txt"]), "a2\n");
    assert_eq!(sh(&["show", "HEAD:b.txt"]), "b\n");
    assert_eq!(sh(&["show", &format!("HEAD:{eph}")]), "g1\n", "the ignored file keeps its old content in the commit");
    assert_eq!(sh(&["diff", "--cached", "--name-only"]).trim(), "", "nothing is left staged");
    assert_eq!(sh(&["diff", "--name-only"]).trim(), eph, "the ignored file is still a change");

    // Only the ignored file selected: nothing to commit, and it names the file.
    r = g.commit(&d, &json!({ "summary": "Only ignored", "paths": [eph] })).await;
    assert_eq!(r["ok"], false);
    assert_eq!(r["skipped"], json!([eph]));
    assert_eq!(sh(&["diff", "--cached", "--name-only"]).trim(), "");

    // The same with a file committed in part (the temporary index).
    w("a.txt", "a2\na3\n");
    let da = g.diff(&d, &json!({ "path": "a.txt", "status": "M", "lines": true })).await;
    r = g.commit(&d, &json!({ "summary": "Part skip", "paths": [eph], "partial": [{ "path": "a.txt", "status": "M", "id": da["diffId"], "excluded": [] }] })).await;
    assert_ok!(r);
    assert_eq!(r["skipped"], json!([eph]));
    assert_eq!(sh(&["show", "HEAD:a.txt"]), "a2\na3\n");
    assert_eq!(sh(&["show", &format!("HEAD:{eph}")]), "g1\n");
    assert_eq!(sh(&["diff", "--cached", "--name-only"]).trim(), "");
}

fn k_of(d: &Value, text: &str) -> Value {
    for h in d["hunks"].as_array().unwrap() {
        for l in h["lines"].as_array().unwrap() {
            if l["text"] == text && l["t"] != " " {
                return l["k"].clone();
            }
        }
    }
    panic!("no line {text}");
}

#[tokio::test]
async fn partial_commits_stage_only_the_selected_lines() {
    if !has_git() {
        return;
    }
    let t = Tmp::new("cas-git-partial-");
    let dir = t.path().to_string();
    let d = v(&dir);
    let g = git();
    let sh = |a: &[&str]| support::sh(&dir, a);
    let w = |n: &str, t: &str| write(&dir, n, t);
    init_repo(&dir);
    w("a.txt", "one\ntwo\nthree\n");
    w("b.txt", "b1\nb2\nb3\n");
    w("other.txt", "o\n");
    sh(&["add", "-A"]);
    sh(&["commit", "-qm", "base"]);

    // A modified file, a new file and a staged rename, each in part; another file's staged change stays staged.
    w("a.txt", "one\nTWO\nthree\nfour\n");
    w("new.txt", "n1\nn2\nn3\n");
    sh(&["mv", "b.txt", "c.txt"]);
    w("c.txt", "b1\nb2\nb3\nc4\nc5\n");
    w("other.txt", "o staged\n");
    sh(&["add", "other.txt"]);
    let da = g.diff(&d, &json!({ "path": "a.txt", "status": "M", "lines": true })).await;
    assert_ok!(da);
    assert_eq!(da["changes"], 3);
    let dn = g.diff(&d, &json!({ "path": "new.txt", "status": "A", "untracked": true, "lines": true })).await;
    assert_eq!(dn["changes"], 3);
    let info = g.info(&d).await;
    let ren = info["files"].as_array().unwrap().iter().find(|f| f["path"] == "c.txt").unwrap().clone();
    assert_eq!(ren["status"], "R");
    let dc = g.diff(&d, &json!({ "path": "c.txt", "oldPath": ren["oldPath"], "status": "R", "lines": true })).await;
    assert_eq!(dc["changes"], 2);
    let mut r = g
        .commit(
            &d,
            &json!({
                "summary": "Part", "description": "Body", "paths": [], "coAuthors": ["Ann Example <ann@example.com>"],
                "partial": [
                    { "path": "a.txt", "status": "M", "id": da["diffId"], "excluded": [k_of(&da, "two"), k_of(&da, "TWO")] },
                    { "path": "new.txt", "status": "A", "untracked": true, "id": dn["diffId"], "excluded": [k_of(&dn, "n2")] },
                    { "path": "c.txt", "oldPath": "b.txt", "status": "R", "id": dc["diffId"], "excluded": [k_of(&dc, "c5")] },
                ],
            }),
        )
        .await;
    assert_ok!(r);
    assert_eq!(sh(&["show", "HEAD:a.txt"]), "one\ntwo\nthree\nfour\n");
    assert_eq!(sh(&["show", "HEAD:new.txt"]), "n1\nn3\n");
    assert_eq!(sh(&["show", "HEAD:c.txt"]), "b1\nb2\nb3\nc4\n");
    assert_eq!(sh(&["ls-tree", "--name-only", "HEAD", "b.txt"]).trim(), "");
    assert_eq!(sh(&["log", "-1", "--format=%B"]).trim(), "Part\n\nBody\n\nCo-authored-by: Ann Example <ann@example.com>");
    assert_eq!(read(&dir, "a.txt"), "one\nTWO\nthree\nfour\n", "the working tree is untouched");
    assert_eq!(sh(&["diff", "--cached", "--name-only"]).trim(), "other.txt", "only the other staged file is still staged");
    let mut st: Vec<(String, String)> = g.info(&d).await["files"].as_array().unwrap().iter().map(|f| (s(f, "status"), s(f, "path"))).collect();
    st.sort();
    assert_eq!(st, [("M", "a.txt"), ("M", "c.txt"), ("M", "new.txt"), ("M", "other.txt")].iter().map(|(a, b)| (a.to_string(), b.to_string())).collect::<Vec<_>>());

    // A selection made on an older diff is refused; hide-whitespace shows git diff -w but keeps the full diff's id.
    let d2 = g.diff(&d, &json!({ "path": "a.txt", "status": "M", "lines": true })).await;
    w("a.txt", "one\nTWO\nthree\nfour\nfive\n");
    r = g.commit(&d, &json!({ "summary": "Stale", "paths": [], "partial": [{ "path": "a.txt", "status": "M", "id": d2["diffId"], "excluded": [0] }] })).await;
    assert_eq!(r["ok"], false);
    assert_eq!(r["stale"], "a.txt");
    w("other.txt", "  o staged\n");
    let wsd = g.diff(&d, &json!({ "path": "other.txt", "status": "M", "lines": true, "ws": true })).await;
    let full = g.diff(&d, &json!({ "path": "other.txt", "status": "M", "lines": true })).await;
    assert_eq!(wsd["ws"], true);
    assert_eq!(wsd["diffId"], full["diffId"]);
    assert!(full["changes"].as_i64().unwrap() > 0);

    // The whole-file path still works next to it, and a bad co-author is refused before anything runs.
    assert_eq!(g.commit(&d, &json!({ "summary": "X", "paths": ["a.txt"], "coAuthors": ["nobody"] })).await["ok"], false);
    r = g.commit(&d, &json!({ "summary": "Whole", "paths": ["a.txt"] })).await;
    assert_ok!(r);
    assert_eq!(sh(&["show", "HEAD:a.txt"]), "one\nTWO\nthree\nfour\nfive\n");
}

#[tokio::test]
async fn image_diffs_and_view_file() {
    if !has_git() {
        return;
    }
    let t = Tmp::new("cas-git-image-");
    let dir = t.path().to_string();
    let d = v(&dir);
    let g = git();
    let sh = |a: &[&str]| support::sh(&dir, a);
    let png1 = base64::engine::general_purpose::STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==").unwrap();
    let mut png2 = png1.clone();
    png2.extend([0, 0, 0, 0]);
    init_repo(&dir);
    write(&dir, "pic.png", &png1);
    write(&dir, "gone.txt", "bye\n");
    sh(&["add", "-A"]);
    sh(&["commit", "-qm", "base"]);
    let base = sh(&["rev-parse", "HEAD"]).trim().to_string();
    write(&dir, "pic.png", &png2);
    let mut x = g.diff(&d, &json!({ "path": "pic.png", "status": "M", "lines": true })).await;
    assert!(ok(&x) && x["image"] == true, "{x}");
    assert_eq!(x["before"]["size"], png1.len());
    assert_eq!(x["after"]["size"], png2.len());
    assert!(x["after"]["dataUrl"].as_str().unwrap().starts_with("data:image/png;base64,"));
    x = g.diff(&d, &json!({ "path": "pic.png", "status": "A", "untracked": true })).await;
    assert_eq!(x["before"], Value::Null);
    // .avif is a picture in the diff too, as it is in the Explorer (renderer/lib/file-types.js).
    write(&dir, "pic.avif", &png1);
    x = g.diff(&d, &json!({ "path": "pic.avif", "status": "A", "untracked": true })).await;
    assert_eq!((x["ok"].clone(), x["image"].clone(), x["mime"].clone()), (json!(true), json!(true), json!("image/avif")));
    std::fs::remove_file(npath::join(&dir, "pic.avif")).unwrap();
    sh(&["rm", "-q", "gone.txt"]);
    sh(&["commit", "-qam", "change"]);
    let head = sh(&["rev-parse", "HEAD"]).trim().to_string();
    x = g.diff(&d, &json!({ "mode": "commit", "sha": head, "path": "pic.png", "status": "M" })).await;
    assert_eq!((x["image"].clone(), x["before"]["size"].clone(), x["after"]["size"].clone()), (json!(true), json!(png1.len()), json!(png2.len())));

    // View file: the working tree, a commit, a deleted file at the commit's parent.
    write(&dir, "pic.png", &png1);
    let mut f = g.file_at(&d, &json!({ "path": "pic.png" })).await;
    assert_eq!(f["size"], png1.len());
    assert_eq!(f["image"], true);
    f = g.file_at(&d, &json!({ "path": "pic.png", "rev": head })).await;
    assert_eq!(f["size"], png2.len());
    f = g.file_at(&d, &json!({ "path": "gone.txt", "rev": format!("{head}^") })).await;
    assert_eq!(f["text"], "bye\n");
    f = g.file_at(&d, &json!({ "path": "gone.txt", "rev": base })).await;
    assert_eq!(f["text"], "bye\n");
    assert_eq!(g.file_at(&d, &json!({ "path": "gone.txt", "rev": head })).await["ok"], false);
    assert_eq!(g.file_at(&d, &json!({ "path": "gone.txt", "rev": "--evil" })).await["ok"], false);
    assert_eq!(g.file_at(&d, &json!({ "path": "../x.txt" })).await["ok"], false);
    let _ = Command::new("git").arg("--version").output();
}

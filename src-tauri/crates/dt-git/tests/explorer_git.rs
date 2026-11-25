// Port of the git parts of test/explorer-git.test.js: Git.status_map against a throwaway repository,
// checked against the porcelain v1 reading the Explorer used to do itself. (Explorer.gitStatus and
// Explorer.within belong to dt-fs.)
mod support;
use dt_git::git::badge_of;
use dt_git::npath;
use serde_json::{json, Map, Value};
use support::*;

/// The Explorer's former porcelain v1 reader, as the reference status_map must match.
fn v1_reference(stdout: &str, repo: &str, root: &str) -> Value {
    let rank = |c: &str| match c {
        "C" => 6,
        "D" => 5,
        "M" | "R" => 4,
        "A" => 3,
        "U" => 2,
        _ => 0,
    };
    let mut files = Map::new();
    let mut dirs = Map::new();
    let recs: Vec<&str> = stdout.split('\0').collect();
    let mut i = 0;
    while i < recs.len() {
        let r = recs[i];
        i += 1;
        if r.len() < 4 {
            continue;
        }
        let xy = &r[..2];
        let p = &r[3..];
        if xy.starts_with('R') || xy.starts_with('C') {
            i += 1;
        }
        let Some(code) = badge_of(xy) else { continue };
        let rel = npath::posix(&npath::relative(root, &npath::resolve2(repo, p))).to_lowercase();
        if rel.starts_with("../") || rel == ".." || npath::is_absolute(&rel) {
            continue;
        }
        let is_dir = p.ends_with('/');
        let key = if is_dir { rel.trim_end_matches('/').to_string() } else { rel.clone() };
        if is_dir {
            dirs.insert(key.clone(), json!(code));
        } else {
            files.insert(key.clone(), json!(code));
        }
        if code == "I" {
            continue;
        }
        let up = if code == "D" { "M" } else { code };
        let parts: Vec<&str> = key.split('/').collect();
        for n in (1..parts.len()).rev() {
            let anc = parts[..n].join("/");
            let cur = dirs.get(&anc).and_then(Value::as_str).map(str::to_string);
            if cur.as_deref().map(|c| c == "I" || rank(up) > rank(c)).unwrap_or(true) {
                dirs.insert(anc, json!(up));
            }
        }
    }
    json!({ "files": files, "dirs": dirs })
}

#[test]
fn badge_of_the_letters_vs_code_shows() {
    for (xy, want) in [("!!", Some("I")), ("??", Some("U")), ("UU", Some("C")), ("AA", Some("C")), ("DD", Some("C")), ("R.", Some("R")), (".D", Some("D")), ("D.", Some("D")), ("A.", Some("A")), ("AM", Some("A")), (".M", Some("M")), (".T", Some("M")), ("C.", None)] {
        assert_eq!(badge_of(xy), want, "{xy}"); // a copy shows nothing
    }
}

#[tokio::test]
async fn status_map_on_a_scratch_repository() {
    if !has_git() {
        return;
    }
    let t = Tmp::new("dt-xgit-");
    let dir = t.path().to_string();
    let g = git();
    let sh = |a: &[&str]| support::sh(&dir, a);
    let w = |n: &str, t: &str| write(&dir, n, t);
    sh(&["init", "-q"]);
    sh(&["config", "user.name", "Test"]);
    sh(&["config", "user.email", "t@example.com"]);
    sh(&["config", "commit.gpgsign", "false"]);
    sh(&["config", "core.autocrlf", "false"]);
    sh(&["symbolic-ref", "HEAD", "refs/heads/main"]);
    w(".gitignore", "build/\n*.log\n");
    w("Mod.txt", "one\n");
    w("del.txt", "gone soon\n");
    w("wt del.txt", "deleted in the working tree\n");
    w("old name.txt", "a file long enough to be found as a rename\n");
    w("src/deep/a.txt", "a\n");
    w("src/b.txt", "b\n");
    w("clash.txt", "base\n");
    sh(&["add", "-A"]);
    sh(&["commit", "-qm", "base"]);
    // A conflict: both branches change clash.txt.
    sh(&["switch", "-q", "-c", "other"]);
    w("clash.txt", "other\n");
    sh(&["commit", "-qam", "other"]);
    sh(&["switch", "-q", "main"]);
    w("clash.txt", "main\n");
    sh(&["commit", "-qam", "main"]);
    assert!(try_sh(&dir, &["merge", "-q", "other"]).is_err());

    w("Mod.txt", "two\n"); // modified (upper case on disk)
    sh(&["rm", "-q", "del.txt"]); // deleted, staged
    std::fs::remove_file(npath::join(&dir, "wt del.txt")).unwrap(); // deleted, unstaged
    sh(&["mv", "old name.txt", "new name.txt"]); // renamed
    w("added.txt", "new\n");
    sh(&["add", "added.txt"]); // added
    w("untracked dir/u.txt", "u\n"); // untracked, in a folder
    w("build/out.bin", "b\n"); // ignored folder
    w("src/deep/x.log", "l\n"); // ignored file: does not colour src/deep
    w("src/deep/a.txt", "changed\n"); // modified, two folders down
    w("src/new.txt", "n\n"); // untracked next to it: src stays M (M outranks U)

    let r = g.status_map(&dir).await;
    assert_eq!(r["ok"], true);
    assert_eq!(s(&r, "repo").to_lowercase(), dir.to_lowercase());
    assert_eq!(
        r["files"],
        json!({
            "mod.txt": "M", "del.txt": "D", "wt del.txt": "D", "new name.txt": "R", "added.txt": "A", "untracked dir/u.txt": "U",
            "src/deep/x.log": "I", "src/deep/a.txt": "M", "src/new.txt": "U", "clash.txt": "C",
        })
    );
    assert_eq!(r["dirs"], json!({ "untracked dir": "U", "build": "I", "src": "M", "src/deep": "M" }));
    // HEAD for the Explorer header's branch chip.
    assert_eq!(r["branch"], "main");
    assert_eq!(r["detached"], false);
    assert_eq!(s(&r, "oid"), sh(&["rev-parse", "HEAD"]).trim());

    // Same answer as the porcelain v1 reading it replaces.
    let v1 = sh(&["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"]);
    let repo = s(&r, "repo");
    assert_eq!(json!({ "files": r["files"], "dirs": r["dirs"] }), v1_reference(&v1, &repo, &dir));

    // A folder inside the repository: keys are relative to it and the rest of the repository is left out.
    let sub = g.status_map(&npath::join(&dir, "src")).await;
    assert_eq!(sub["files"], json!({ "deep/x.log": "I", "deep/a.txt": "M", "new.txt": "U" }));
    assert_eq!(sub["dirs"], json!({ "deep": "M" }));
    assert_eq!(json!({ "files": sub["files"], "dirs": sub["dirs"] }), v1_reference(&v1, &repo, &npath::join(&dir, "src")));

    // A deletion colours its folders as a change, never as deleted: the folders are still on disk.
    std::fs::remove_file(npath::join(&dir, "src\\b.txt")).unwrap();
    let d = g.status_map(&dir).await;
    assert_eq!(d["files"]["src/b.txt"], "D");
    assert_eq!(d["dirs"]["src"], "M");
    assert_eq!(d["dirs"]["src/deep"], "M");
    std::fs::remove_file(npath::join(&dir, "src\\deep\\a.txt")).unwrap();
    let d = g.status_map(&dir).await;
    assert_eq!(d["files"]["src/deep/a.txt"], "D");
    assert_eq!(d["dirs"]["src"], "M");
    assert_eq!(d["dirs"]["src/deep"], "M"); // only a deletion inside: still M, not D

    // No index rewrite: status ran without optional locks, so nothing is left behind.
    assert!(!exists(&dir, ".git/index.lock"));
}

/// The files behind the Explorer's ghost rows: deleted, still in HEAD, spelled as git spells them.
#[tokio::test]
async fn status_map_lists_the_deleted_files_head_still_has() {
    if !has_git() {
        return;
    }
    let t = Tmp::new("dt-xgit-");
    let dir = t.path().to_string();
    let sh = |a: &[&str]| support::sh(&dir, a);
    let w = |n: &str, t: &str| write(&dir, n, t);
    let rm = |n: &str| std::fs::remove_file(npath::join(&dir, n)).unwrap();
    sh(&["init", "-q"]);
    sh(&["config", "user.name", "Test"]);
    sh(&["config", "user.email", "t@example.com"]);
    sh(&["config", "commit.gpgsign", "false"]);
    sh(&["config", "core.autocrlf", "false"]);
    for n in ["Keep.txt", "Staged Gone.txt", "Src/Deep/Gone.txt", "Src/Edited.txt", "Src/stays.txt", "moved from.txt"] {
        w(n, &format!("the text of {n}, long enough for git to see a rename\n"));
    }
    sh(&["add", "-A"]);
    sh(&["commit", "-qm", "base"]);
    assert_eq!(git().status_map(&dir).await["deleted"], json!([]));

    sh(&["rm", "-q", "Staged Gone.txt"]); // deleted, staged
    std::fs::remove_dir_all(npath::join(&dir, "Src\\Deep")).unwrap(); // deleted with its folder, unstaged
    w("Src/Edited.txt", "staged edit\n");
    sh(&["add", "Src/Edited.txt"]);
    rm("Src\\Edited.txt"); // staged edits, then deleted
    w("never committed.txt", "x\n");
    sh(&["add", "never committed.txt"]);
    rm("never committed.txt"); // AD: not in HEAD
    w("plain.txt", "x\n");
    rm("plain.txt"); // never tracked
    std::fs::rename(npath::join(&dir, "moved from.txt"), npath::join(&dir, "moved to.txt")).unwrap();
    let row = |rel: &str, path: &str, staged: bool| json!({ "rel": rel, "path": path, "staged": staged });
    let sorted = |v: &Value| {
        let mut l = v.as_array().unwrap().clone();
        l.sort_by_key(|d| s(d, "rel"));
        Value::Array(l)
    };
    let r = git().status_map(&dir).await;
    assert_eq!(
        sorted(&r["deleted"]),
        json!([
            row("Src/Deep/Gone.txt", "Src/Deep/Gone.txt", false),
            row("Src/Edited.txt", "Src/Edited.txt", true),
            row("Staged Gone.txt", "Staged Gone.txt", false),
            row("moved from.txt", "moved from.txt", false), // a rename git has not been told about
        ])
    );
    assert_eq!(r["files"]["never committed.txt"], "D"); // the badge map is unchanged

    // Inside the repository: rel is from the folder, path from the repository's top.
    let sub = git().status_map(&npath::join(&dir, "Src")).await;
    assert_eq!(sorted(&sub["deleted"]), json!([row("Deep/Gone.txt", "Src/Deep/Gone.txt", false), row("Edited.txt", "Src/Edited.txt", true)]));

    // Staged, the rename is one R entry and its old name is no longer deleted.
    sh(&["add", "moved from.txt", "moved to.txt"]);
    let r = git().status_map(&dir).await;
    assert!(!r["deleted"].as_array().unwrap().iter().any(|d| d["rel"] == "moved from.txt"));
    assert_eq!(r["files"]["moved to.txt"], "R");

    // What Restore sends: discard brings each one back as HEAD has it, staged edits or not.
    let list: Vec<Value> = r["deleted"].as_array().unwrap().iter().map(|d| json!({ "path": d["path"], "status": "D" })).collect();
    assert_eq!(list.len(), 3);
    let back = git().discard(&json!(dir), &json!(list)).await;
    assert_eq!(back["ok"], true, "{back}");
    assert!(exists(&dir, "Src/Deep/Gone.txt") && exists(&dir, "Staged Gone.txt"));
    assert_eq!(std::fs::read_to_string(npath::join(&dir, "Src\\Edited.txt")).unwrap(), "the text of Src/Edited.txt, long enough for git to see a rename\n");
    assert_eq!(git().status_map(&dir).await["deleted"], json!([]));
}

#[tokio::test]
async fn status_map_names_a_detached_head() {
    if !has_git() {
        return;
    }
    let t = Tmp::new("dt-xgit-");
    let dir = t.path().to_string();
    let sh = |a: &[&str]| support::sh(&dir, a);
    sh(&["init", "-q"]);
    sh(&["config", "user.name", "Test"]);
    sh(&["config", "user.email", "t@example.com"]);
    sh(&["config", "commit.gpgsign", "false"]);
    sh(&["symbolic-ref", "HEAD", "refs/heads/main"]);
    // Before the first commit: the branch, no commit yet.
    let unborn = git().status_map(&dir).await;
    assert_eq!(unborn["branch"], "main");
    assert_eq!(unborn["oid"], Value::Null);
    write(&dir, "a.txt", "a
");
    sh(&["add", "-A"]);
    sh(&["commit", "-qm", "a"]);
    let head = sh(&["rev-parse", "HEAD"]).trim().to_string();
    sh(&["checkout", "-q", "--detach", "HEAD"]);
    let r = git().status_map(&dir).await;
    assert_eq!(r["branch"], Value::Null);
    assert_eq!(r["detached"], true);
    assert_eq!(s(&r, "oid"), head);
}

#[tokio::test]
async fn status_map_outside_a_repository() {
    if !has_git() {
        return;
    }
    let t = Tmp::new("dt-xgit-none-");
    let r = git().status_map(t.path()).await;
    assert_eq!(r, json!({ "ok": true, "repo": null, "files": {}, "dirs": {}, "reason": "not a git repository" }));
}

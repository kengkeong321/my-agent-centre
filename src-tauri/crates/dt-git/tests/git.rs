// Port of test/git.test.js: the output parsers, and the commands against a throwaway repository.
mod support;
use dt_git::git::*;
use dt_git::npath;
use regex::Regex;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use support::*;

#[test]
fn status_v2_branch_headers_renames_conflicts_and_untracked() {
    let out = [
        "# branch.oid 1234567890abcdef", "# branch.head main", "# branch.upstream origin/main", "# branch.ab +2 -1", "# stash 3",
        "1 .M N... 100644 100644 100644 aaa bbb src/a b.js",
        "2 R. N... 100644 100644 100644 aaa bbb R100 new name.txt", "old name.txt",
        "u UU N... 100644 100644 100644 100644 aaa bbb ccc clash.txt",
        "? fresh.txt",
        "1 A. N... 000000 100644 100644 000 bbb added.txt",
        "1 D. N... 100644 000000 000000 aaa 000 gone.txt", "",
    ]
    .join("\0");
    let s = parse_status_v2(&out);
    assert_eq!(s.branch.as_deref(), Some("main"));
    assert_eq!(s.upstream.as_deref(), Some("origin/main"));
    assert_eq!((s.ahead, s.behind, s.stash), (2, 1, 3));
    let got: Vec<(String, String)> = s.files.iter().map(|f| (f.path.clone(), f.status.clone())).collect();
    let want: Vec<(String, String)> = [("src/a b.js", "M"), ("new name.txt", "R"), ("clash.txt", "C"), ("fresh.txt", "A"), ("added.txt", "A"), ("gone.txt", "D")]
        .iter()
        .map(|(a, b)| (a.to_string(), b.to_string()))
        .collect();
    assert_eq!(got, want);
    assert_eq!(s.files[1].old_path.as_deref(), Some("old name.txt"));
    assert!(!s.files[0].staged);
    assert!(s.files[0].unstaged);
    assert!(s.files[3].untracked);
}

#[test]
fn status_v2_unborn_and_detached_heads() {
    assert_eq!(parse_status_v2("# branch.oid (initial)\0# branch.head main\0").oid, None);
    let d = parse_status_v2("# branch.oid abc\0# branch.head (detached)\0");
    assert!(d.detached);
    assert_eq!(d.branch, None);
}

#[test]
fn log_and_name_status_parsers() {
    let rec = ["abc123", "abc", "p1 p2", "Ann", "a@x", "1700000000", "HEAD -> main, origin/main", "Fix it", "Body line\n"].join("\x1f") + "\x1e";
    let c = parse_log(&format!("{rec}\n{rec}"));
    assert_eq!(c.len(), 2);
    assert_eq!(c[0].parents, vec!["p1", "p2"]);
    assert_eq!(c[0].refs, vec!["HEAD -> main", "origin/main"]);
    assert_eq!(c[0].date, json!(1700000000000i64));
    assert_eq!(c[0].body, "Body line");
    let f = parse_name_status(&["M", "a.txt", "R087", "old.txt", "new.txt", "A", "b c.txt", "D", "d.txt", ""].join("\0"));
    assert_eq!(
        serde_json::to_value(&f).unwrap(),
        json!([
            { "status": "M", "oldPath": null, "path": "a.txt" }, { "status": "R", "oldPath": "old.txt", "path": "new.txt" },
            { "status": "A", "oldPath": null, "path": "b c.txt" }, { "status": "D", "oldPath": null, "path": "d.txt" },
        ])
    );
}

#[test]
fn remote_urls_become_web_pages() {
    assert_eq!(web_url("git@github.com:owner/repo.git").as_deref(), Some("https://github.com/owner/repo"));
    assert_eq!(web_url("https://user@github.com/owner/repo.git").as_deref(), Some("https://github.com/owner/repo"));
    assert_eq!(web_url("ssh://git@github.com:22/owner/repo").as_deref(), Some("https://github.com/owner/repo"));
    assert_eq!(web_url("C:\\repos\\thing"), None);
    assert_eq!(web_url(""), None);
}

#[test]
fn only_connection_failures_are_retried() {
    let r = |stderr: &str| RunResult { code: 128, stderr: stderr.into(), ..Default::default() };
    for e in [
        "fatal: unable to access 'https://github.com/o/r.git/': Failed to connect to github.com port 443 after 21051 ms: Could not connect to server",
        "fatal: unable to access 'https://github.com/o/r.git/': Could not resolve host: github.com",
        "fatal: unable to access 'https://github.com/o/r.git/': Recv failure: Connection was reset",
        "error: RPC failed; curl 56 OpenSSL SSL_read: Connection was reset\nfatal: early EOF",
        "fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 502",
        "ssh: connect to host github.com port 22: Connection timed out",
    ] {
        assert!(is_net_error(&r(e)), "{e}");
    }
    for e in [
        "fatal: Authentication failed for 'https://github.com/o/r.git/'",
        "fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 403",
        "remote: Repository not found.\nfatal: repository 'https://github.com/o/r.git/' not found",
        "CONFLICT (content): Merge conflict in a.txt",
    ] {
        assert!(!is_net_error(&r(e)), "{e}");
    }
    let net = "fatal: Failed to connect to github.com port 443";
    assert!(!is_net_error(&RunResult { canceled: true, ..r(net) }));
    assert!(!is_net_error(&RunResult { timed_out: true, ..r(net) }));
    assert!(!is_net_error(&RunResult { code: 0, ..r(net) }));
}

/// A repository whose remote refuses every connection, and a progress callback that counts the failures.
fn unreachable_repo(dir: &str) -> (Progress, Arc<Mutex<usize>>) {
    init_repo(dir);
    support::sh(dir, &["remote", "add", "origin", "http://127.0.0.1:1/x.git"]);
    let tries = Arc::new(Mutex::new(0usize));
    let t = tries.clone();
    let progress: Progress = Arc::new(move |v: Value| {
        if v.as_str().map(|s| s.contains("unable to access")).unwrap_or(false) {
            *t.lock().unwrap() += 1;
        }
    });
    (progress, tries)
}

#[tokio::test]
async fn a_fetch_that_cannot_connect_is_tried_three_times() {
    if !has_git() {
        return;
    }
    let t = Tmp::new("dt-git-retry-");
    let dir = t.path().to_string();
    let (progress, tries) = unreachable_repo(&dir);
    let r = git().fetch(&json!(dir), Some(progress)).await;
    assert_eq!(r["ok"], false);
    assert!(r["error"].as_str().unwrap().contains("unable to access"), "{r}");
    assert_eq!(*tries.lock().unwrap(), 3);
}

#[tokio::test]
async fn cancel_stops_a_fetch_waiting_to_retry() {
    if !has_git() {
        return;
    }
    let t = Tmp::new("dt-git-retry-cancel-");
    let dir = t.path().to_string();
    let (progress, tries) = unreachable_repo(&dir);
    let g = Arc::new(git());
    let run = tokio::spawn({
        let (g, dir) = (g.clone(), dir.clone());
        async move { g.fetch(&json!(dir), Some(progress)).await }
    });
    while *tries.lock().unwrap() == 0 {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    let asked = std::time::Instant::now();
    assert_eq!(g.cancel(&json!(dir))["ok"], true);
    let r = run.await.unwrap();
    assert_eq!(r["error"], "Canceled.");
    assert!(asked.elapsed() < std::time::Duration::from_millis(1000));
    assert_eq!(*tries.lock().unwrap(), 1);
}

/// A server that accepts and never answers holds the clone open; stopping it must leave nothing behind.
#[tokio::test]
async fn a_stopped_clone_leaves_no_folder_so_it_can_be_tried_again() {
    if !has_git() {
        return;
    }
    let t = Tmp::new("dt-git-clone-stop-");
    let dir = t.path().to_string();
    let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/x.git", server.local_addr().unwrap());
    let dest = std::path::Path::new(&dir).join("x");
    let g = Arc::new(git());
    for _ in 0..2 {
        let run = tokio::spawn({
            let (g, dir, url) = (g.clone(), dir.clone(), url.clone());
            async move { Git::clone(&g, Some(&json!(url)), Some(&json!(dir)), Some(&json!("x")), None).await }
        });
        while !dest.join(".git").join("config").exists() {
            assert!(!run.is_finished(), "{:?}", run.await);
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert_eq!(g.cancel(&json!(dest.to_string_lossy()))["ok"], true);
        assert_eq!(run.await.unwrap()["error"], "Canceled.");
        assert!(!dest.exists());
    }
}

// ── Combining stashes
#[tokio::test]
async fn stashes_combine_into_one_or_are_left_as_they_were() {
    if !has_git() {
        return;
    }
    let t = Tmp::new("dt-git-stash-");
    let dir = t.path().to_string();
    init_repo(&dir);
    let g = git();
    let d = || v(&dir);
    let w = |n: &str, t: &str| write(&dir, n, t);
    let mut r;
    // 3 of 4 stashes, made on two different commits, become one; the one between them stays.
    let mut lines: Vec<String> = (1..=9).map(|n| n.to_string()).collect();
    let text = |l: &[String]| l.join("\n") + "\n";
    w("n.txt", &text(&lines));
    assert_ok!(g.commit(&d(), &json!({ "summary": "Numbers", "paths": ["n.txt"] })).await);
    let was = lines.clone();
    lines[0] = "one".into();
    w("n.txt", &text(&lines));
    w("dir/u1.txt", "u1\n");
    let c1 = g.stash(&d(), &v("First")).await["sha"].clone();
    w("n.txt", &text(&[&["ONE".to_string()], &was[1..]].concat()));
    let c2 = g.stash(&d(), &v("Middle")).await["sha"].clone();
    w("later.txt", "later\n");
    assert_ok!(g.commit(&d(), &json!({ "summary": "Later", "paths": ["later.txt"] })).await);
    lines = was.clone();
    lines[8] = "nine".into();
    w("n.txt", &text(&lines));
    let c3 = g.stash(&d(), &v("Third")).await["sha"].clone();
    w("u4 é.txt", "u4\n");
    let c4 = g.stash(&d(), &Value::Null).await["sha"].clone();
    w("later.txt", "being edited\n");
    let shas = |l: &Value| l["list"].as_array().unwrap().iter().map(|x| x["sha"].clone()).collect::<Vec<_>>();
    let before = shas(&g.stash_list(&d()).await);
    r = g.stash_combine(&d(), &json!([c1, c2]), &v("x")).await;
    assert!(!ok(&r) && r["conflict"] == true, "{r}");
    assert_eq!(r["files"], json!(["n.txt"]));
    for bad in [json!([c1]), json!([c1, c1]), json!([c1, "stash@{0}"]), json!([]), Value::Null] {
        assert!(!ok(&g.stash_combine(&d(), &bad, &v("x")).await), "{bad}");
    }
    assert!(!ok(&g.stash_combine(&d(), &json!([c1, c3]), &v("  ")).await), "a name is needed");
    assert_eq!(shas(&g.stash_list(&d()).await), before, "a refusal leaves every stash");
    r = g.stash_combine(&d(), &json!([c1, c4, c3]), &v("All of it")).await;
    assert_ok!(r);
    assert!(r.get("error").is_none(), "{r}");
    let all = r["sha"].clone();
    let l = g.stash_list(&d()).await;
    assert_eq!(shas(&l), vec![all.clone(), c2.clone()]);
    assert_eq!(l["list"][0]["message"], "On main: All of it");
    assert_eq!(read(&dir, "later.txt"), "being edited\n", "the working tree is not touched");
    let mut cp: Vec<String> = g.stash_files(&d(), Some(&all)).await["files"].as_array().unwrap().iter().map(|f| s(f, "path")).collect();
    cp.sort();
    assert_eq!(cp, vec!["dir/u1.txt", "n.txt", "u4 é.txt"]);
    let sd = g.diff(&d(), &json!({ "mode": "stash", "sha": all, "path": "dir/u1.txt", "status": "A" })).await;
    assert_eq!(s(&sd, "modified"), "u1\n");
    assert_ok!(g.stash_pop(&d(), &all).await);
    lines[0] = "one".into();
    assert_eq!(read(&dir, "n.txt"), text(&lines));
    assert_eq!(read(&dir, "u4 é.txt"), "u4\n");
    assert_ok!(g.stash_drop(&d(), &c2).await);
    // The same new file with different content in two stashes: refused, naming it.
    assert_ok!(g.discard(&d(), &json!([{ "path": "n.txt", "status": "M" }, { "path": "later.txt", "status": "M" }, { "path": "dir/u1.txt", "status": "A", "untracked": true }, { "path": "u4 é.txt", "status": "A", "untracked": true }])).await);
    w("same.txt", "x\n");
    let e1 = g.stash(&d(), &Value::Null).await["sha"].clone();
    w("same.txt", "y\n");
    let e2 = g.stash(&d(), &Value::Null).await["sha"].clone();
    r = g.stash_combine(&d(), &json!([e1, e2]), &v("x")).await;
    assert_eq!(r["files"], json!(["same.txt"]), "{r}");
    assert_ok!(g.stash_drop(&d(), &e1).await);
    assert_ok!(g.stash_drop(&d(), &e2).await);
}

// ── Against a real repository
#[tokio::test]
async fn git_commands_on_a_scratch_repository() {
    if !has_git() {
        return;
    }
    let t = Tmp::new("dt-git-");
    let dir = t.path().to_string();
    let remote_t = Tmp::new("dt-git-remote-");
    let remote_dir = remote_t.path().to_string();
    let trashed: Arc<Mutex<Vec<PathBuf>>> = Arc::default();
    // A folder sent to the bin is a Discard's backup: its files are read here before it goes.
    let binned: Arc<Mutex<Vec<(String, String, String)>>> = Arc::default();
    let (tr, bn) = (trashed.clone(), binned.clone());
    let trash: Trash = Arc::new(move |p: PathBuf| {
        let (tr, bn) = (tr.clone(), bn.clone());
        Box::pin(async move {
            tr.lock().unwrap().push(p.clone());
            if p.is_dir() {
                fn files(root: &std::path::Path, d: &std::path::Path, out: &mut Vec<(String, String)>) {
                    for e in std::fs::read_dir(d).unwrap().flatten() {
                        let ep = e.path();
                        if ep.is_dir() {
                            files(root, &ep, out);
                        } else {
                            let rel = ep.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/");
                            out.push((rel, std::fs::read_to_string(&ep).unwrap()));
                        }
                    }
                }
                let mut out = Vec::new();
                files(&p, &p, &mut out);
                let name = p.file_name().unwrap().to_string_lossy().into_owned();
                for (rel, text) in out {
                    bn.lock().unwrap().push((name.clone(), rel, text));
                }
                std::fs::remove_dir_all(&p).unwrap();
            } else {
                std::fs::remove_file(&p).unwrap();
            }
            Ok(())
        })
    });
    let g = Git::with_trash(Arc::new(dt_core::Null), trash);
    let d = || v(&dir);
    let sh = |a: &[&str]| support::sh(&dir, a);
    let w = |n: &str, t: &str| write(&dir, n, t);

    let init = g.init(&d()).await;
    assert_ok!(init);
    sh(&["config", "user.name", "Test"]);
    sh(&["config", "user.email", "t@example.com"]);
    sh(&["config", "commit.gpgsign", "false"]);
    sh(&["config", "core.autocrlf", "false"]);
    sh(&["symbolic-ref", "HEAD", "refs/heads/main"]);

    // Initial commit of only the ticked file.
    w("a.txt", "one\n");
    w("b [x].txt", "bee\n");
    let mut info = g.info(&d()).await;
    assert_ok!(info);
    assert_eq!(info["oid"], Value::Null);
    assert_eq!(info["files"].as_array().unwrap().len(), 2);
    let mut r = g.commit(&d(), &json!({ "summary": "First", "description": "#1 keeps its hash", "paths": ["a.txt"] })).await;
    assert_ok!(r);
    info = g.info(&d()).await;
    assert_eq!(info["files"].as_array().unwrap().iter().map(|f| s(f, "path")).collect::<Vec<_>>(), vec!["b [x].txt"]);
    assert!(sh(&["log", "-1", "--format=%B"]).contains("#1 keeps its hash"));

    // Diff of a modified file, then commit the bracketed name (literal pathspec).
    w("a.txt", "two\n");
    let df = g.diff(&d(), &json!({ "path": "a.txt", "status": "M" })).await;
    assert_eq!((s(&df, "original"), s(&df, "modified")), ("one\n".into(), "two\n".into()));
    r = g.commit(&d(), &json!({ "summary": "Second", "paths": ["a.txt", "b [x].txt"] })).await;
    assert_ok!(r);
    assert_eq!(g.info(&d()).await["files"].as_array().unwrap().len(), 0);

    // History and one commit's files.
    let log = g.log(&d(), &Value::Null).await;
    let commits = log["commits"].as_array().unwrap().clone();
    assert_eq!(commits.iter().map(|c| s(c, "summary")).collect::<Vec<_>>(), vec!["Second", "First"]);
    assert_eq!(log["unpushed"].as_array().unwrap().len(), 2);
    let cf = g.commit_files(&d(), &commits[0]["sha"]).await;
    let mut files: Vec<(String, String)> = cf["files"].as_array().unwrap().iter().map(|f| (s(f, "status"), s(f, "path"))).collect();
    files.sort();
    assert_eq!(files, vec![("A".to_string(), "b [x].txt".to_string()), ("M".into(), "a.txt".into())]);
    assert_eq!((cf["added"].clone(), cf["removed"].clone()), (json!(2), json!(1))); // a.txt one → two (+1 −1), b [x].txt new (+1)
    let root = g.commit_files(&d(), &commits[1]["sha"]).await;
    assert_eq!((root["added"].clone(), root["removed"].clone()), (json!(1), json!(0))); // root commit: a.txt added with one line
    let cd = g.diff(&d(), &json!({ "mode": "commit", "sha": commits[0]["sha"], "path": "a.txt", "status": "M" })).await;
    assert_eq!((s(&cd, "original"), s(&cd, "modified")), ("one\n".into(), "two\n".into()));

    // Amend the message only.
    r = g.commit(&d(), &json!({ "summary": "Second, amended", "amend": true, "paths": [] })).await;
    assert_ok!(r);
    assert_eq!(sh(&["log", "-1", "--format=%s"]).trim(), "Second, amended");

    // Deletions (one staged with git rm, one only gone from disk) and a staged rename commit cleanly.
    w("c.txt", "c\n");
    w("d.txt", "d\n");
    w("e.txt", "e\n");
    assert_ok!(g.commit(&d(), &json!({ "summary": "cde", "paths": ["c.txt", "d.txt", "e.txt"] })).await);
    sh(&["rm", "-q", "c.txt"]);
    std::fs::remove_file(npath::join(&dir, "d.txt")).unwrap();
    sh(&["mv", "e.txt", "f.txt"]);
    info = g.info(&d()).await;
    let mut st: Vec<(String, String)> = info["files"].as_array().unwrap().iter().map(|f| (s(f, "status"), s(f, "path"))).collect();
    st.sort();
    assert_eq!(st, vec![("D".to_string(), "c.txt".to_string()), ("D".into(), "d.txt".into()), ("R".into(), "f.txt".into())]);
    let paths: Vec<Value> = info["files"].as_array().unwrap().iter().flat_map(|f| if f["oldPath"].is_string() { vec![f["path"].clone(), f["oldPath"].clone()] } else { vec![f["path"].clone()] }).collect();
    r = g.commit(&d(), &json!({ "summary": "Delete and rename", "paths": paths })).await;
    assert_ok!(r);
    assert_eq!(g.info(&d()).await["files"].as_array().unwrap().len(), 0);

    // Discard: a tracked edit goes back, a new file goes to the bin.
    w("a.txt", "changed\n");
    w("new.txt", "new\n");
    r = g.discard(&d(), &json!([{ "path": "a.txt", "status": "M" }, { "path": "new.txt", "status": "A", "untracked": true }])).await;
    assert_ok!(r);
    assert_eq!(read(&dir, "a.txt"), "two\n");
    // The edit went to the bin first, in one "<repo> discarded <date time>" folder; then the new file.
    {
        let trashed = trashed.lock().unwrap();
        let binned = binned.lock().unwrap();
        assert_eq!(trashed.len(), 2);
        let re = Regex::new(&format!(r"^{} discarded \d{{4}}-\d\d-\d\d \d\d-\d\d-\d\d$", regex::escape(&npath::basename(&dir)))).unwrap();
        assert!(re.is_match(&binned[0].0), "{}", binned[0].0);
        assert_eq!(binned.iter().map(|b| (b.1.clone(), b.2.clone())).collect::<Vec<_>>(), vec![("a.txt".to_string(), "changed\n".to_string())]);
        assert_eq!(trashed[1].file_name().unwrap(), "new.txt");
        assert!(!trashed[0].parent().unwrap().exists(), "the temporary parent is removed");
    }

    // A backup that cannot reach the bin discards nothing.
    w("a.txt", "kept\n");
    let failing = Git::with_trash(Arc::new(dt_core::Null), Arc::new(|_| Box::pin(async { Err("bin full".to_string()) })));
    r = failing.discard(&d(), &json!([{ "path": "a.txt", "status": "M" }])).await;
    assert_eq!(r["ok"], false);
    assert!(s(&r, "error").contains("nothing was discarded: bin full"), "{r}");
    assert_eq!(read(&dir, "a.txt"), "kept\n");
    r = g.discard(&d(), &json!([{ "path": "a.txt", "status": "M" }])).await;
    assert_ok!(r);
    trashed.lock().unwrap().clear();
    binned.lock().unwrap().clear();

    // Branches: create, switch, commit, merge back, delete.
    r = g.create_branch(&d(), &v("feature/x"), &Value::Null).await;
    assert_ok!(r);
    assert_eq!(g.create_branch(&d(), &v("bad name.."), &Value::Null).await["ok"], false);
    w("f.txt", "feature\n");
    assert_ok!(g.commit(&d(), &json!({ "summary": "Feature", "paths": ["f.txt"] })).await);
    assert_ok!(g.checkout(&d(), &v("main"), &Value::Null).await);
    r = g.merge(&d(), &v("feature/x")).await;
    assert_ok!(r);
    let br = g.branches(&d()).await;
    let mut names: Vec<String> = br["local"].as_array().unwrap().iter().map(|b| s(b, "name")).collect();
    names.sort();
    assert_eq!(names, vec!["feature/x", "main"]);
    assert_eq!(br["local"].as_array().unwrap().iter().find(|b| b["name"] == "main").unwrap()["current"], true);
    assert_ok!(g.rename_branch(&d(), &v("feature/x"), &v("feature/y")).await);
    assert_ok!(g.delete_branch(&d(), &v("feature/y"), &Value::Null).await);

    // Stash and restore, including an untracked file.
    w("a.txt", "stashed\n");
    w("u.txt", "untracked\n");
    r = g.stash(&d(), &v("wip")).await;
    assert_ok!(r);
    assert!(Regex::new("^[0-9a-f]{40}$").unwrap().is_match(&s(&r, "sha")));
    let first = r["sha"].clone();
    assert_eq!(g.info(&d()).await["stash"], 1);
    assert_eq!(g.stash_list(&d()).await["list"][0]["sha"], first);
    let sf = g.stash_files(&d(), Some(&first)).await;
    let mut sp: Vec<String> = sf["files"].as_array().unwrap().iter().map(|f| s(f, "path")).collect();
    sp.sort();
    assert_eq!(sp, vec!["a.txt", "u.txt"]);
    let sd = g.diff(&d(), &json!({ "mode": "stash", "sha": first, "path": "u.txt", "status": "A" })).await;
    assert_eq!(s(&sd, "modified"), "untracked\n");
    // A second stash on top: pop and drop act on the stash whose sha they get, never on stash@{0}.
    w("b.txt", "second\n");
    let second = g.stash(&d(), &Value::Null).await["sha"].clone();
    assert!(second.is_string() && second != first);
    assert_eq!(g.stash_pop(&d(), &v("stash@{0}")).await["error"], "That stash no longer exists.", "positional refs are refused");
    assert_ok!(g.stash_pop(&d(), &first).await);
    assert_eq!(read(&dir, "u.txt"), "untracked\n");
    assert!(!exists(&dir, "b.txt"), "the newer stash stayed stashed");
    assert_eq!(g.stash_pop(&d(), &first).await["error"], "That stash no longer exists.");
    assert_ok!(g.stash_drop(&d(), &second).await);
    assert_eq!(g.info(&d()).await["stash"], 0);
    assert_ok!(g.discard(&d(), &json!([{ "path": "a.txt", "status": "M" }, { "path": "u.txt", "status": "A", "untracked": true }])).await);
    let n = g.stash(&d(), &Value::Null).await;
    assert!(ok(&n) && n["none"] == true && n.get("sha").is_none(), "nothing to stash: no sha");

    // Conflict: merge stops, abort cleans up.
    assert_ok!(g.create_branch(&d(), &v("other"), &Value::Null).await);
    w("a.txt", "other side\n");
    assert_ok!(g.commit(&d(), &json!({ "summary": "Other", "paths": ["a.txt"] })).await);
    assert_ok!(g.checkout(&d(), &v("main"), &Value::Null).await);
    w("a.txt", "main side\n");
    assert_ok!(g.commit(&d(), &json!({ "summary": "Main", "paths": ["a.txt"] })).await);
    r = g.merge(&d(), &v("other")).await;
    assert_eq!(r["ok"], false);
    assert_eq!(r["conflict"], true);
    info = g.info(&d()).await;
    assert_eq!(info["state"], "merge");
    assert_eq!(info["conflicted"], 1);
    assert_ok!(g.abort(&d()).await);
    assert_eq!(g.info(&d()).await["state"], Value::Null);

    // Undo the last commit: the change stays, the message comes back.
    r = g.undo_last_commit(&d()).await;
    assert_ok!(r);
    assert_eq!(r["summary"], "Main");
    assert_eq!(g.info(&d()).await["files"][0]["path"], "a.txt");
    assert_ok!(g.commit(&d(), &json!({ "summary": "Main again", "paths": ["a.txt"] })).await);

    // Revert.
    let head = g.log(&d(), &Value::Null).await["commits"][0]["sha"].clone();
    assert_ok!(g.revert(&d(), &head).await);
    assert_eq!(read(&dir, "a.txt"), "two\n");

    // Publish to a bare remote, then a pushed commit cannot be undone.
    support::sh(&remote_dir, &["init", "--bare", "-q"]);
    sh(&["remote", "add", "origin", &remote_dir]);
    r = g.push(&d(), PushOpts::default(), None).await;
    assert_ok!(r);
    assert_eq!(r["published"], true);
    info = g.info(&d()).await;
    assert_eq!(info["upstream"], "origin/main");
    assert_eq!(g.undo_last_commit(&d()).await["ok"], false);
    assert_ok!(g.fetch(&d(), None).await);
    assert_ok!(g.pull(&d(), None).await);

    // Fetch many: the excluded repository, missing folders and repositories with no remote are skipped.
    {
        let clone = Tmp::new("dt-git-clone-");
        let lone = Tmp::new("dt-git-lone-");
        support::sh(&std::env::temp_dir().to_string_lossy(), &["clone", "-q", &remote_dir, clone.path()]);
        support::sh(lone.path(), &["init", "-q"]);
        let missing = npath::join(&std::env::temp_dir().to_string_lossy(), "dt-git-missing-x");
        let m = g.fetch_many(&json!([dir, clone.path(), clone.path(), lone.path(), missing]), &json!({ "exclude": dir })).await;
        assert_ok!(m);
        assert_eq!(m["fetched"].as_array().unwrap().iter().map(|p| p.as_str().unwrap().to_lowercase()).collect::<Vec<_>>(), vec![clone.path().to_lowercase()]);
        assert_eq!(m["failed"], json!([]));
        assert_eq!(m["canceled"], false);
    }

    // Ignore.
    assert_ok!(g.ignore(&d(), &v("*.log")).await);
    assert!(read(&dir, ".gitignore").split('\n').any(|l| l == "*.log"));

    // Paths outside the repository are refused.
    assert_eq!(g.diff(&d(), &json!({ "path": "../evil.txt" })).await["ok"], false);
    assert_eq!(g.info(&v(&std::env::temp_dir().to_string_lossy())).await["ok"], false);
}

#[tokio::test]
async fn a_merge_resolved_to_one_side_commits_with_no_files_left() {
    if !has_git() {
        return;
    }
    let t = Tmp::new("dt-git-merge-");
    let dir = t.path().to_string();
    let g = git();
    let sh = |a: &[&str]| support::sh(&dir, a);
    let w = |n: &str, t: &str| write(&dir, n, t);
    init_repo(&dir);
    w("a.txt", "base\n");
    sh(&["add", "-A"]);
    sh(&["commit", "-qm", "base"]);
    sh(&["switch", "-qc", "side"]);
    w("a.txt", "side\n");
    sh(&["commit", "-qam", "side"]);
    sh(&["switch", "-q", "main"]);
    w("a.txt", "main\n");
    sh(&["commit", "-qam", "main"]);
    assert_eq!(g.merge(&v(&dir), &v("side")).await["conflict"], true);
    w("a.txt", "main\n"); // keep main's side: nothing differs from HEAD afterwards
    assert_ok!(g.mark_resolved(&v(&dir), &json!(["a.txt"])).await);
    let info = g.info(&v(&dir)).await;
    assert_eq!(info["state"], "merge");
    assert_eq!(info["files"].as_array().unwrap().len(), 0);
    let r = g.commit(&v(&dir), &json!({ "summary": "Merge branch 'side'", "paths": [] })).await;
    assert_ok!(r);
    assert_eq!(g.info(&v(&dir)).await["state"], Value::Null);
    assert_eq!(sh(&["rev-list", "--parents", "-n", "1", "HEAD"]).trim().split(' ').count(), 3);
}

#[test]
fn diff_parser_and_partial_patches() {
    let out = ["diff --git a/a.txt b/a.txt", "index 1..2 100644", "--- a/a.txt", "+++ b/a.txt", "@@ -1,3 +1,4 @@", " one", "-two", "+TWO", " three", "+four", ""].join("\n");
    let (hunks, changes) = parse_diff(&out);
    assert_eq!(changes, 3);
    let got: Vec<(String, String, Option<i64>, Option<i64>, Option<i64>)> = hunks[0].lines.iter().map(|l| (l.t.clone(), l.text.clone(), l.o, l.n, l.k)).collect();
    let want = vec![
        (" ".to_string(), "one".to_string(), Some(1), Some(1), None),
        ("-".into(), "two".into(), Some(2), None, Some(0)),
        ("+".into(), "TWO".into(), None, Some(2), Some(1)),
        (" ".into(), "three".into(), Some(3), Some(3), None),
        ("+".into(), "four".into(), None, Some(4), Some(2)),
    ];
    assert_eq!(got, want);
    assert_eq!(format_patch("a.txt", false, &hunks, |k| k == 2).as_deref(), Some("--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,4 @@\n one\n two\n three\n+four\n"));
    assert_eq!(format_patch("a.txt", false, &hunks, |k| k < 2).as_deref(), Some("--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n"));
    assert_eq!(format_patch("a.txt", false, &hunks, |_| false), None);
    // A new file with no newline at its end: unselected lines are dropped, the marker follows its line.
    let (n, _) = parse_diff("--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1,2 @@\n+n1\n+n2\n\\ No newline at end of file\n");
    assert!(n[0].lines[1].no_eol);
    assert_eq!(format_patch("n.txt", true, &n, |k| k == 1).as_deref(), Some("--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1 @@\n+n2\n\\ No newline at end of file\n"));
}

#[test]
fn co_author_trailers() {
    let ca = |n: &str, e: &str| CoAuthor { name: n.into(), email: e.into() };
    assert_eq!(parse_co_author("Ann Example <ann@example.com>"), Some(ca("Ann Example", "ann@example.com")));
    assert_eq!(parse_co_author("bob@example.com"), Some(ca("bob", "bob@example.com")));
    assert_eq!(parse_co_author("@ann"), None);
    assert_eq!(parse_co_author("Ann"), None);
    let ann = ca("Ann", "a@x.com");
    assert_eq!(with_co_authors("Fix", &[ann.clone()]), "Fix\n\nCo-authored-by: Ann <a@x.com>\n");
    assert_eq!(with_co_authors("Fix\n\nBody text.", &[ann.clone(), ann.clone()]), "Fix\n\nBody text.\n\nCo-authored-by: Ann <a@x.com>\n");
    assert_eq!(with_co_authors("Fix\n\nSigned-off-by: Me <m@x.com>", &[ann.clone()]), "Fix\n\nSigned-off-by: Me <m@x.com>\nCo-authored-by: Ann <a@x.com>\n");
    assert_eq!(with_co_authors("Fix\n\nCo-authored-by: Ann <a@x.com>", &[ann]), "Fix\n\nCo-authored-by: Ann <a@x.com>\n");
    assert_eq!(with_co_authors("Fix", &[]), "Fix\n");
}

#[tokio::test]
async fn call_dispatches_channels_and_streams_progress_to_the_window() {
    if !has_git() {
        return;
    }
    let r = remote_repo("dt-git-call-");
    let rec = dt_core::Recorder::new();
    let g = Git::with_trash(rec.clone(), rm_trash());
    let info = g.call("git:info", &[v(&r.dir)], "main").await.unwrap();
    assert_ok!(info);
    assert_eq!(info["branch"], "main");
    assert_eq!(g.call("undo", &[Value::Null], "main").await.unwrap()["error"], "No repository selected.");
    assert!(g.call("git:nope", &[], "main").await.is_err());
    assert!(g.call("git:clone", &[Value::Null], "main").await.is_err(), "main.js destructures the first argument");
    r.commit("p.txt", "p\n", None);
    let p = g.call("git:push", &[v(&r.dir), json!({ "tags": [], "force": false })], "w2").await.unwrap();
    assert_ok!(p);
    let ev = rec.events();
    assert!(!ev.is_empty(), "push printed progress");
    for (label, name, payload) in ev {
        assert_eq!(label.as_deref(), Some("w2"));
        assert_eq!(name, "git:progress");
        assert_eq!(payload["op"], "push");
        assert_eq!(payload["repo"], v(&r.dir));
        assert!(payload["line"].is_string());
    }
}

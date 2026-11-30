//! The Search engine (the query logic is dt-logic's search_query), against
//! throwaway folders — a plain folder and a git repository.
use super::*;
use crate::{NoShell, ValidateFn};
use std::path::Path;

fn has_git() -> bool {
    dt_core::proc::std_command("git").arg("--version").output().is_ok_and(|o| o.status.success())
}

/// A folder with the given files.
fn tree(files: &[(&str, &[u8])]) -> (tempfile::TempDir, String) {
    let d = tempfile::tempdir().unwrap();
    let root = node::realpath(&d.path().to_string_lossy()).unwrap();
    for (rel, body) in files {
        let p = Path::new(&root).join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, body).unwrap();
    }
    (d, root)
}

fn engine(cfg: Value, git: bool) -> Search {
    let mut ex = json!({ "exclude": [".git"] });
    for (k, v) in cfg.as_object().cloned().unwrap_or_default() {
        ex[k] = v;
    }
    let config = json!({ "explorer": ex });
    let validate: ValidateFn = Arc::new(crate::folders::validate);
    let g: Arc<dyn GitPort> = Arc::new(dt_git::Git::new(dt_core::Recorder::new()));
    let explorer = Arc::new(Explorer::new(Arc::new(move || config.clone()), validate, g.clone(), Arc::new(NoShell)));
    Search::new(explorer, git.then_some(g))
}

fn rels(r: &Value) -> Vec<String> {
    r["files"].as_array().unwrap().iter().map(|f| f["rel"].as_str().unwrap().to_string()).collect()
}
fn bump(p: &str) {
    std::fs::File::options().write(true).open(p).unwrap().set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(5)).unwrap();
}
fn picks(r: &Value) -> Value {
    Value::Array(r["files"].as_array().unwrap().iter().map(|f| json!({ "path": f["path"], "mtimeMs": f["mtimeMs"] })).collect())
}

#[tokio::test]
async fn find_in_a_plain_folder_skips_node_modules_binary_and_oversized_files() {
    let big = format!("hello {}", "x".repeat(200));
    let (_d, root) = tree(&[("a.txt", b"hello world"), ("sub/b.js", b"say hello\nhello again"), ("node_modules/x/c.js", b"hello"), ("bin.dat", &[104, 101, 108, 108, 111, 0, 1]), ("big.txt", big.as_bytes())]);
    let r = engine(json!({ "maxFileBytes": 100 }), false).find(&json!({ "root": root, "query": "hello" })).await;
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(rels(&r), ["a.txt", "sub/b.js"]);
    assert_eq!(r["matchCount"], 3);
    assert_eq!(r["files"][1]["path"], node::join(&[&root, "sub", "b.js"]));
    let lines: Vec<&Value> = r["files"][1]["matches"].as_array().unwrap().iter().map(|m| &m["line"]).collect();
    assert_eq!(lines, [&json!(1), &json!(2)]);
}

#[tokio::test]
async fn find_applies_the_include_and_exclude_boxes() {
    let (_d, root) = tree(&[("a.js", b"k"), ("b.ts", b"k"), ("src/c.js", b"k"), ("src/gen/d.js", b"k")]);
    let s = engine(json!({}), false);
    assert_eq!(rels(&s.find(&json!({ "root": root, "query": "k", "include": "*.js" })).await), ["a.js", "src/c.js", "src/gen/d.js"]);
    assert_eq!(rels(&s.find(&json!({ "root": root, "query": "k", "include": "src", "exclude": "gen" })).await), ["src/c.js"]);
}

#[tokio::test]
async fn inside_a_git_repository_gitignore_decides() {
    if !has_git() {
        return;
    }
    let (_d, root) = tree(&[(".gitignore", b"ignored/\n*.log\n"), ("kept.txt", b"zz"), ("ignored/x.txt", b"zz"), ("a.log", b"zz"), ("new.txt", b"zz"), ("node_modules/m.js", b"zz")]);
    for a in [&["init", "-q"][..], &["add", "kept.txt"]] {
        dt_core::proc::std_command("git").args(a).current_dir(&root).output().unwrap();
    }
    let r = engine(json!({}), true).find(&json!({ "root": root, "query": "zz" })).await;
    assert_eq!(rels(&r), ["kept.txt", "new.txt", "node_modules/m.js"], "untracked files count; ignored ones do not");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_newer_search_cancels_the_one_in_progress() {
    let names: Vec<String> = (0..300).map(|i| format!("f{i}.txt")).collect();
    let files: Vec<(&str, &[u8])> = names.iter().map(|n| (n.as_str(), &b"match me"[..])).collect();
    let (_d, root) = tree(&files);
    let s = Arc::new(engine(json!({}), false));
    let (s1, r1) = (s.clone(), root.clone());
    let first = tokio::spawn(async move { s1.find(&json!({ "root": r1, "query": "match" })).await });
    // The first has started (taken its number) before the second asks.
    while s.seq.load(Ordering::SeqCst) == 0 {
        tokio::task::yield_now().await;
    }
    let second = s.find(&json!({ "root": root, "query": "me" })).await;
    assert_eq!(first.await.unwrap(), json!({ "ok": false, "canceled": true }));
    assert_eq!(second["fileCount"], 300);
}

#[tokio::test]
async fn a_bad_expression_comes_back_as_an_error() {
    let (_d, root) = tree(&[("a.txt", b"x")]);
    let r = engine(json!({}), false).find(&json!({ "root": root, "query": "[", "regex": true })).await;
    assert_eq!(r["ok"], false);
    assert!(r["error"].as_str().unwrap().contains("Invalid regular expression"), "{r}");
}

#[tokio::test]
async fn replace_keeps_the_bom_and_crlf_line_endings() {
    let (_d, root) = tree(&[("a.txt", "\u{feff}old one\r\nold two\r\n".as_bytes())]);
    let s = engine(json!({}), false);
    let found = s.find(&json!({ "root": root, "query": "old" })).await;
    let r = s.replace(&json!({ "root": root, "query": "old", "replacement": "new", "files": picks(&found) })).await;
    assert_eq!(r["count"], 2);
    assert_eq!(std::fs::read(node::join(&[&root, "a.txt"])).unwrap(), "\u{feff}new one\r\nnew two\r\n".as_bytes());
}

#[tokio::test]
async fn replace_only_the_chosen_offsets_and_leave_a_changed_file_alone() {
    let (_d, root) = tree(&[("a.txt", b"x x x"), ("b.txt", b"x")]);
    let s = engine(json!({}), false);
    let found = s.find(&json!({ "root": root, "query": "x" })).await;
    let (a, b) = (&found["files"][0], &found["files"][1]);
    let bp = b["path"].as_str().unwrap();
    std::fs::write(bp, "x changed").unwrap();
    bump(bp);
    let r = s
        .replace(&json!({ "root": root, "query": "x", "replacement": "y", "files": [
            { "path": a["path"], "mtimeMs": a["mtimeMs"], "offsets": [a["matches"][1]["offset"]] },
            { "path": b["path"], "mtimeMs": b["mtimeMs"] },
        ] }))
        .await;
    assert_eq!(std::fs::read_to_string(a["path"].as_str().unwrap()).unwrap(), "x y x");
    assert_eq!(r["results"][1]["stale"], true);
    assert_eq!(std::fs::read_to_string(bp).unwrap(), "x changed");
}

#[tokio::test]
async fn replace_refuses_a_path_outside_the_root() {
    let (_d, root) = tree(&[("a.txt", b"x")]);
    let (_e, other) = tree(&[("b.txt", b"x")]);
    let r = engine(json!({}), false).replace(&json!({ "root": root, "query": "x", "replacement": "y", "files": [{ "path": node::join(&[&other, "b.txt"]) }] })).await;
    assert_eq!(r["results"][0]["ok"], false);
    assert_eq!(std::fs::read_to_string(node::join(&[&other, "b.txt"])).unwrap(), "x");
}

#[tokio::test]
async fn undo_puts_back_the_exact_bytes_and_only_once() {
    let before = "\u{feff}old one\r\nold two\r\n".as_bytes();
    let (_d, root) = tree(&[("a.txt", before), ("b.txt", b"old")]);
    let s = engine(json!({}), false);
    let found = s.find(&json!({ "root": root, "query": "old" })).await;
    let r = s.replace(&json!({ "root": root, "query": "old", "replacement": "new", "files": picks(&found) })).await;
    assert!(r["undoId"].is_number());
    let u = s.undo(&json!({ "id": r["undoId"] })).await;
    assert_eq!(u["ok"], true);
    assert_eq!(u["count"], 2);
    assert_eq!(std::fs::read(node::join(&[&root, "a.txt"])).unwrap(), before);
    assert_eq!(std::fs::read_to_string(node::join(&[&root, "b.txt"])).unwrap(), "old");
    assert_eq!(s.undo(&json!({ "id": r["undoId"] })).await["ok"], false);
}

#[tokio::test]
async fn undo_leaves_a_file_changed_after_the_replace_alone_and_refuses_an_older_batch() {
    let (_d, root) = tree(&[("a.txt", b"x"), ("b.txt", b"x")]);
    let s = engine(json!({}), false);
    let found = s.find(&json!({ "root": root, "query": "x" })).await;
    let first = s.replace(&json!({ "root": root, "query": "x", "replacement": "y", "files": picks(&found) })).await;
    let again = s.find(&json!({ "root": root, "query": "y" })).await;
    let second = s.replace(&json!({ "root": root, "query": "y", "replacement": "z", "files": picks(&again) })).await;
    assert_eq!(s.undo(&json!({ "id": first["undoId"] })).await["ok"], false);
    let b = node::join(&[&root, "b.txt"]);
    std::fs::write(&b, "z edited").unwrap();
    bump(&b);
    let u = s.undo(&json!({ "id": second["undoId"] })).await;
    assert_eq!(u["count"], 1);
    assert_eq!(std::fs::read_to_string(node::join(&[&root, "a.txt"])).unwrap(), "y");
    assert_eq!(u["results"].as_array().unwrap().iter().find(|x| x["path"] == b.as_str()).unwrap()["stale"], true);
    assert_eq!(std::fs::read_to_string(&b).unwrap(), "z edited");
}

#[tokio::test]
async fn replace_keeps_no_undo_when_the_old_text_is_over_the_cap() {
    let (_d, root) = tree(&[("a.txt", b"x x x x")]);
    let mut s = engine(json!({}), false);
    s.undo_cap = 3;
    let found = s.find(&json!({ "root": root, "query": "x" })).await;
    let r = s.replace(&json!({ "root": root, "query": "x", "replacement": "y", "files": picks(&found) })).await;
    assert_eq!(r["count"], 4);
    assert_eq!(r["undoId"], Value::Null);
}

#[tokio::test]
async fn each_window_has_its_own_engine() {
    let (_d, root) = tree(&[("a.txt", b"k")]);
    let s = engine(json!({}), false);
    let hub = SearchHub::new(s.explorer.clone(), None);
    assert!(!Arc::ptr_eq(&hub.search_for("main"), &hub.search_for("main-2")));
    assert!(Arc::ptr_eq(&hub.search_for("main"), &hub.search_for("main")));
    let r = hub.call("search:find", &[json!({ "root": root, "query": "k" })], "main").await.unwrap();
    assert_eq!(r["fileCount"], 1);
    assert_eq!(hub.call("search:undo", &[Value::Null], "main").await.unwrap()["error"], "Nothing to undo.");
    hub.window_closed("main");
}

/// Asks until the root's first build is done (it runs in the background).
async fn suggest_ready(hub: &SearchHub, root: &str, path: &str, prefix: &str) -> Value {
    for _ in 0..200 {
        let r = hub.call("search:suggest", &[json!({ "root": root, "path": path, "prefix": prefix })], "main").await.unwrap();
        if r["building"] != true {
            return r;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    panic!("the index never finished building");
}

#[tokio::test]
async fn suggest_learns_the_project_and_follows_changed_files() {
    let (_d, root) = tree(&[
        ("a.cs", b"await _db.ExecuteAsync(p);\nawait _db.ExecuteAsync(p);\nawait _db.QueryAsync(q);\n"),
        ("b.dart", b"await _db.fromDart();\n"),
        ("node_modules/x/c.cs", b"await _db.Hidden();\nawait _db.Hidden();\nawait _db.Hidden();\n"),
        ("d.min.js", b"await _db.minified();\n"),
    ]);
    let s = engine(json!({}), false);
    let hub = SearchHub::new(s.explorer.clone(), None);
    let first = hub.call("search:suggest", &[json!({ "root": root, "path": "x.cs", "prefix": "await _db" })], "main").await.unwrap();
    assert_eq!(first, json!({ "ok": true, "text": null, "building": true }));
    let r = suggest_ready(&hub, &root, "x.cs", "await _db").await;
    assert_eq!(r["text"], ".ExecuteAsync(p);", "{r}");
    assert_eq!(suggest_ready(&hub, &root, "x.dart", "await _db").await["text"], ".fromDart();");
    assert_eq!(suggest_ready(&hub, &root, "x.js", "await _db").await["text"], Value::Null, "minified files are skipped");

    let a = node::join(&[&root, "a.cs"]);
    std::fs::write(&a, "await _db.QueryAsync(q);\n").unwrap();
    hub.call("search:suggestDirty", &[json!({ "root": root, "paths": [a] })], "main").await.unwrap();
    assert_eq!(suggest_ready(&hub, &root, "x.cs", "await _db").await["text"], ".QueryAsync(q);");
    std::fs::remove_file(&a).unwrap();
    hub.call("search:suggestDirty", &[json!({ "root": root, "paths": [a] })], "main").await.unwrap();
    assert_eq!(suggest_ready(&hub, &root, "x.cs", "await _db").await["text"], Value::Null);

    let hidden = node::join(&[&root, "node_modules", "x", "c.cs"]);
    hub.call("search:suggestDirty", &[json!({ "root": root, "paths": [hidden] })], "main").await.unwrap();
    assert_eq!(suggest_ready(&hub, &root, "x.cs", "await _db").await["text"], Value::Null, "skipped folders stay skipped");
}

#[tokio::test]
async fn suggest_refuses_a_missing_root() {
    let s = engine(json!({}), false);
    let hub = SearchHub::new(s.explorer.clone(), None);
    let r = hub.call("search:suggest", &[json!({ "root": "Z:/no/such/folder", "path": "a.cs", "prefix": "abc" })], "main").await.unwrap();
    assert_eq!(r["ok"], false, "{r}");
}

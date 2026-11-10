// Port of test/git-settings.test.js. ───── Repository settings: remote, .gitignore, identity ──────────────────
// Global config goes to a temporary file (GIT_CONFIG_GLOBAL) for this test binary's whole run (one test per
// binary, so setting the variable races nothing); the real ~/.gitconfig is compared byte for byte.
mod support;
use cdt_git::git::sanitized_repo_name;
use cdt_git::npath;
use serde_json::{json, Value};
use support::*;

#[tokio::test]
async fn repository_settings_set_url_add_origin_the_gitignore_local_vs_global_identity() {
    if !has_git() {
        return;
    }
    let t = Tmp::new("cas-git-settings-");
    let dir = t.path().to_string();
    let d = v(&dir);
    let cfg = Tmp::new("cas-git-global-");
    let global_file = cfg.join("gitconfig");
    let real_file = cdt_core::dirs::home().join(".gitconfig");
    let real = std::fs::read(&real_file).ok();
    // The only git test in this binary, set before it spawns git.
    std::env::set_var("GIT_CONFIG_GLOBAL", &global_file);
    let sh = |a: &[&str]| support::sh(&dir, a);
    sh(&["init", "-q", "-b", "main"]);
    sh(&["config", "core.autocrlf", "false"]);
    write(&dir, "a.txt", "a\n");
    sh(&["add", "-A"]);
    sh(&["-c", "user.name=Setup", "-c", "user.email=setup@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "one"]);
    let g = git();
    // Global identity: empty, then set (into the temporary file); a name git would refuse is refused.
    assert_eq!(g.global_identity().await, json!({ "ok": true, "name": "", "email": "" }));
    let mut r = g.set_global_identity(&json!({ "name": "Global Gal", "email": "gg@example.com" })).await;
    assert_ok!(r);
    assert_eq!(r["name"], "Global Gal");
    assert!(std::fs::read_to_string(&global_file).unwrap().contains("name = Global Gal"));
    assert_eq!(g.set_global_identity(&json!({ "name": "...", "email": "x@y" })).await["error"], "Name is invalid, it consists only of disallowed characters.");
    // The dialog's first read: no remote, no .gitignore, no local identity, the global one.
    let mut st = g.settings(&d).await;
    assert_ok!(st);
    assert_eq!(st["remote"], Value::Null);
    assert_eq!(st["ignore"], Value::Null);
    assert_eq!(st["local"], json!({ "name": null, "email": null }));
    assert_eq!(st["global"], json!({ "name": "Global Gal", "email": "gg@example.com" }));
    assert_eq!(st["description"], "", "git init's placeholder description counts as none");
    // Remote: no remote adds origin; then set-url changes it; a blank URL is refused.
    r = g.save_settings(&d, &json!({ "remoteUrl": " https://example.com/one.git " })).await;
    assert_ok!(r);
    assert_eq!(r["added"], true);
    assert_eq!(sh(&["remote", "get-url", "origin"]).trim(), "https://example.com/one.git");
    r = g.save_settings(&d, &json!({ "remoteUrl": "git@github.com:owner/two.git" })).await;
    assert_ok!(r);
    assert_eq!(r["added"], false);
    assert_eq!(sh(&["remote", "get-url", "origin"]).trim(), "git@github.com:owner/two.git");
    assert_eq!(sh(&["remote"]).trim(), "origin", "set-url, not a second remote");
    assert_eq!(g.save_settings(&d, &json!({ "remoteUrl": "   " })).await["ok"], false);
    st = g.settings(&d).await;
    assert_eq!(st["remote"], json!({ "name": "origin", "url": "git@github.com:owner/two.git", "web": "https://github.com/owner/two" }));
    // .gitignore: written whole with a final newline, read back; CRLF kept for a CRLF file; '' deletes it.
    let ign = npath::join(&dir, ".gitignore");
    assert_ok!(g.save_settings(&d, &json!({ "ignore": "node_modules/\n*.log" })).await);
    assert_eq!(std::fs::read_to_string(&ign).unwrap(), "node_modules/\n*.log\n");
    assert_eq!(g.settings(&d).await["ignore"], "node_modules/\n*.log\n");
    std::fs::write(&ign, "a\r\nb\r\n").unwrap();
    assert_ok!(g.save_settings(&d, &json!({ "ignore": "a\nb\nc" })).await);
    assert_eq!(std::fs::read_to_string(&ign).unwrap(), "a\r\nb\r\nc\r\n");
    assert_ok!(g.save_settings(&d, &json!({ "ignore": "" })).await);
    assert!(!std::path::Path::new(&ign).exists());
    // Use a local Git config: this repository only; the global one stays.
    r = g.save_settings(&d, &json!({ "config": { "location": "local", "name": "Local Lu", "email": "ll@example.com" } })).await;
    assert_ok!(r);
    assert_eq!(sh(&["config", "--local", "user.name"]).trim(), "Local Lu");
    let mut info = g.info(&d).await;
    assert_eq!((s(&info, "userName"), s(&info, "userEmail")), ("Local Lu".into(), "ll@example.com".into()));
    assert_eq!(g.global_identity().await["name"], "Global Gal");
    assert_eq!(g.settings(&d).await["local"], json!({ "name": "Local Lu", "email": "ll@example.com" }));
    assert_eq!(g.save_settings(&d, &json!({ "config": { "location": "local", "name": "<>", "email": "x@y" } })).await["ok"], false);
    // Back to the global config: the local values are removed (twice is fine: nothing left to remove).
    assert_ok!(g.save_settings(&d, &json!({ "config": { "location": "global" } })).await);
    assert_ok!(g.save_settings(&d, &json!({ "config": { "location": "global" } })).await);
    info = g.info(&d).await;
    assert_eq!((s(&info, "userName"), s(&info, "userEmail")), ("Global Gal".into(), "gg@example.com".into()));
    assert_eq!(g.settings(&d).await["local"], json!({ "name": null, "email": null }));
    let now = std::fs::read(&real_file).ok();
    assert_eq!(real, now, "the real ~/.gitconfig is unchanged");
}

#[test]
fn sanitized_repository_names_as_github_desktop_publishes_them() {
    assert_eq!(sanitized_repo_name("My Agent Centre"), "My-Agent-Centre");
    assert_eq!(sanitized_repo_name("a.b_c-d"), "a.b_c-d");
    assert_eq!(sanitized_repo_name("caf\u{e9} \u{1F680}!"), "caf----", "non-ASCII letters, emoji and punctuation become -");
}
// ─────────────────────────────────────────────────────────

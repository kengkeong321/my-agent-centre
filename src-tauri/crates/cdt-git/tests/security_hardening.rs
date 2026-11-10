// Port of the git parts of test/security-hardening.test.js: git against a hostile repository's own config.
mod support;
use cdt_git::git::RunOpts;
use support::*;

/// A repository whose a.txt has a change; prog(name) is a program that leaves a marker if git ever runs it
/// ("#" drops the arguments git adds).
fn hostile_repo() -> Tmp {
    let t = Tmp::new("cdt-sec-");
    let dir = t.path();
    sh(dir, &["init", "-q"]);
    write(dir, "a.txt", "one\n");
    sh(dir, &["add", "."]);
    sh(dir, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x"]);
    write(dir, "a.txt", "two\n");
    t
}
fn marker(t: &Tmp, name: &str) -> String {
    t.join(name).replace('\\', "/")
}
fn prog(t: &Tmp, name: &str) -> String {
    format!("echo ran > \"{}\"; exit 1 #", marker(t, name))
}

#[tokio::test]
async fn status_map_does_not_run_the_core_fsmonitor_of_a_repository_it_opens() {
    if !has_git() {
        return;
    }
    let t = hostile_repo();
    sh(t.path(), &["config", "core.fsmonitor", &prog(&t, "fsmonitor")]);
    git().status_map(t.path()).await;
    assert!(!std::path::Path::new(&marker(&t, "fsmonitor")).exists());
}

#[tokio::test]
async fn git_diff_does_not_run_the_external_diff_or_textconv_program_of_a_repository_it_opens() {
    if !has_git() {
        return;
    }
    let t = hostile_repo();
    sh(t.path(), &["config", "diff.external", &prog(&t, "external")]);
    sh(t.path(), &["config", "diff.x.textconv", &prog(&t, "textconv")]);
    write(t.path(), ".gitattributes", "a.txt diff=x\n");
    let r = git().run(t.path(), &["diff", "HEAD", "--", "a.txt"], RunOpts::default()).await;
    assert_eq!(r.code, 0, "{}", r.stderr);
    assert!(r.stdout.contains("+two"));
    assert!(!std::path::Path::new(&marker(&t, "external")).exists());
    assert!(!std::path::Path::new(&marker(&t, "textconv")).exists());
}

#[tokio::test]
async fn run_stops_at_its_time_limit_and_cancel_stops_a_keyed_run() {
    if !has_git() {
        return;
    }
    let t = hostile_repo();
    let g = git();
    // A hook that waits keeps git busy past the limit. (The test binary itself still waits for the hook at
    // its end: tokio's runtime finishes the pipe reader parked on the hook's handle before it shuts down.)
    write(t.path(), ".git/hooks/pre-commit", "#!/bin/sh\nsleep 6\n");
    sh(t.path(), &["config", "user.name", "t"]);
    sh(t.path(), &["config", "user.email", "t@t"]);
    let o = RunOpts { timeout: Some(500), ..Default::default() };
    let started = std::time::Instant::now();
    let r = g.run(t.path(), &["commit", "-qam", "slow"], o).await;
    assert!(r.timed_out);
    // The hook still holds git's pipes: run answers after a short grace, not when the hook ends.
    assert!(started.elapsed() < std::time::Duration::from_secs(4), "{:?}", started.elapsed());
    assert_eq!(cdt_git::git::err_text(&r, None), "git took too long and was stopped.");
    let key = t.path().to_lowercase();
    let o = RunOpts { key: Some(key.clone()), ..Default::default() };
    let run = g.run(t.path(), &["commit", "-qam", "slow"], o);
    let cancel = async {
        // Wait for the run to register, then cancel it.
        for _ in 0..200 {
            if g.cancel(&serde_json::json!(t.path()))["ok"] == true {
                return true;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        false
    };
    let started = std::time::Instant::now();
    let (r, canceled) = tokio::join!(run, cancel);
    assert!(started.elapsed() < std::time::Duration::from_secs(4), "{:?}", started.elapsed());
    assert!(canceled);
    assert!(r.canceled);
    assert_eq!(cdt_git::git::err_text(&r, None), "Canceled.");
    assert_eq!(g.cancel(&serde_json::json!(t.path()))["error"], "Nothing is running.");
}

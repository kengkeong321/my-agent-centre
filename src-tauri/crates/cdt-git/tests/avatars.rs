// Port of test/avatars.test.js: GitHub profile pictures for the GitHub tab: email → URL, and the fetcher's cache.
mod support;
use cdt_git::avatars::{avatar_url, login_of, Avatars};
use cdt_git::fetch::{Fetch, Request, Response};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use support::Tmp;

#[test]
fn emails_map_to_picture_urls() {
    assert_eq!(avatar_url("149408063+kengkeong321@users.noreply.github.com", None).as_deref(), Some("https://avatars.githubusercontent.com/u/149408063?s=64&v=4"));
    assert_eq!(avatar_url("Octocat@users.noreply.github.com", Some(&json!(40))).as_deref(), Some("https://github.com/octocat.png?size=40"));
    assert_eq!(avatar_url("Ann.Lee@Example.com", None).as_deref(), Some("https://avatars.githubusercontent.com/u/e?email=ann.lee%40example.com&s=64"));
    assert_eq!(avatar_url("", None), None);
    assert_eq!(avatar_url("not-an-email", None), None);
    assert_eq!(login_of("149408063+kengkeong321@users.noreply.github.com").as_deref(), Some("kengkeong321"));
    assert_eq!(login_of("a@example.com"), None);
}

fn png() -> Vec<u8> {
    let hex = "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4c40000000049454e44ae426082";
    (0..hex.len()).step_by(2).map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap()).collect()
}

#[tokio::test]
async fn fetches_once_caches_on_disk_and_remembers_failures() {
    let t = Tmp::new("cas-av-");
    let dir = t.path().to_string();
    let calls: Arc<Mutex<Vec<String>>> = Arc::default();
    let c2 = calls.clone();
    let fetch: Fetch = Arc::new(move |req: Request| {
        let calls = c2.clone();
        Box::pin(async move {
            calls.lock().unwrap().push(req.url.clone());
            tokio::time::sleep(Duration::from_millis(20)).await;
            if req.url.contains("nobody") {
                return Ok(Response::new(404, &[("content-type", "text/html")], b"no".to_vec()));
            }
            if req.url.contains("html") {
                return Ok(Response::new(200, &[("content-type", "text/html")], b"<html>".to_vec()));
            }
            Ok(Response::new(200, &[("content-type", "image/png")], png()))
        })
    });
    let n = || calls.lock().unwrap().len();
    let a = Avatars::new(&dir, fetch.clone());
    let r = a.get(&json!(["Me@Example.com", "me@example.com", "nobody@example.invalid", "html@example.com", "junk"])).await;
    assert!(r["me@example.com"].as_str().unwrap().starts_with("data:image/png;base64,"));
    assert_eq!(r["nobody@example.invalid"], Value::Null);
    assert_eq!(r["html@example.com"], Value::Null);
    assert_eq!(r.as_object().unwrap().len(), 3);
    assert_eq!(n(), 3); // the same email in two cases is fetched once
    a.get(&json!(["me@example.com", "nobody@example.invalid"])).await;
    assert_eq!(n(), 3); // memory hit, and the failure is remembered
    let b = Avatars::new(&dir, fetch.clone());
    let r2 = b.get(&json!(["me@example.com"])).await;
    assert_eq!(r2["me@example.com"], r["me@example.com"]);
    assert_eq!(n(), 3); // disk hit in a new instance
    // Two calls at once share one download.
    let c = Avatars::new(format!("{dir}\\other"), fetch);
    let xs = json!(["x@example.com"]);
    tokio::join!(c.get(&xs), c.get(&xs));
    assert_eq!(calls.lock().unwrap().iter().filter(|u| u.contains("x%40example.com")).count(), 1);
}

#[tokio::test]
async fn a_network_error_gives_null_not_a_throw() {
    let fetch: Fetch = Arc::new(|_| Box::pin(async { Err("offline".to_string()) }));
    let a = Avatars::new(std::env::temp_dir().join("cas-av-none"), fetch);
    assert_eq!(a.get(&json!(["a@example.com"])).await, json!({ "a@example.com": null }));
    assert_eq!(a.call("git:avatars", &[json!(["a@example.com"])], "main").await.unwrap(), json!({ "ok": true, "map": { "a@example.com": null } }));
}

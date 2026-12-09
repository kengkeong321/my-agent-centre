//! What changed in the Claude Code and Codex CLIs: which version this PC last ran, the "What's new" entry a
//! version change leaves for the page, and the release notes for that change, read from each project's
//! official changelog.
//!
//! - Claude Code: CHANGELOG.md in anthropics/claude-code on GitHub (`## 2.1.330` headings, newest first).
//!   The page links to the official changelog at code.claude.com.
//! - Codex: GitHub releases of openai/codex (tag `rust-v0.171.0`, markdown body). Pre-releases are skipped.
//!
//! Notes are fetched only when the page asks for them (a version changed, or Settings → What's new), never
//! by the update poll, and the last answer per engine is kept on disk so reopening needs no network.
use crate::claude::cmp_version;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::Duration;

pub const CLAUDE_CHANGELOG_RAW: &str = "https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md";
pub const CLAUDE_CHANGELOG_PAGE: &str = "https://code.claude.com/docs/en/changelog";
pub const CODEX_RELEASES_API: &str = "https://api.github.com/repos/openai/codex/releases/tags";
pub const CODEX_RELEASES_PAGE: &str = "https://github.com/openai/codex/releases";
/// The top of CHANGELOG.md (the whole file is about 1.4 MB); the full file is read only when the range
/// does not reach the version the PC came from.
const CLAUDE_RANGE: &str = "bytes=0-524287";
pub const MAX_CLAUDE_VERSIONS: usize = 15;
pub const MAX_CODEX_VERSIONS: usize = 10;

// ───── Pure rules ────────────────────────────────────────────────────
/// "rust-v0.171.0" / "v2.1.3" / "2.1.3" → "0.171.0" / "2.1.3".
fn bare(v: &str) -> &str {
    let v = v.trim();
    let v = v.strip_prefix("rust-").unwrap_or(v);
    v.strip_prefix('v').unwrap_or(v)
}

/// Inside (from, to]: newer than `from` (any version when None) and not newer than `to`.
pub fn in_range(v: &str, from: Option<&str>, to: &str) -> bool {
    cmp_version(v, to) <= 0 && from.map_or(cmp_version(v, to) == 0, |f| cmp_version(v, f) > 0)
}

/// The `## x.y.z` headings of CHANGELOG.md, in file order, as (version, line index).
fn claude_headings(text: &str) -> Vec<(String, usize)> {
    let re = regex::Regex::new(r"^##\s+v?(\d+\.\d+\.\d+)\s*$").unwrap();
    text.lines().enumerate().filter_map(|(i, l)| re.captures(l.trim_end()).map(|c| (c[1].to_string(), i))).collect()
}

/// Whether `text` holds every section needed for (from, to]: a heading at or below `from` closes the newest
/// sections; with no `from`, a heading older than `to` closes the `to` section.
pub fn claude_complete(text: &str, from: Option<&str>, to: &str) -> bool {
    claude_headings(text).iter().any(|(v, _)| match from {
        Some(f) => cmp_version(v, f) <= 0,
        None => cmp_version(v, to) < 0,
    })
}

/// The sections of CHANGELOG.md inside (from, to], newest first, at most `max`; the bool is true when more
/// were left out. Each section is its bullet lines, heading removed, trimmed.
pub fn claude_sections(text: &str, from: Option<&str>, to: &str, max: usize) -> (Vec<Value>, bool) {
    let lines: Vec<&str> = text.lines().collect();
    let heads = claude_headings(text);
    let mut out = Vec::new();
    let mut more = false;
    for (n, (v, at)) in heads.iter().enumerate() {
        if !in_range(v, from, to) {
            continue;
        }
        if out.len() == max {
            more = true;
            break;
        }
        let end = heads.get(n + 1).map_or(lines.len(), |(_, e)| *e);
        let body = lines[at + 1..end].join("\n").trim().to_string();
        out.push(json!({ "version": v, "url": CLAUDE_CHANGELOG_PAGE, "markdown": body }));
    }
    (out, more)
}

/// A GitHub release body made safe for the page's markdown renderer, which shows raw HTML as text:
/// comments and tags dropped, runs of blank lines folded.
pub fn strip_html(body: &str) -> String {
    let no_comments = regex::Regex::new(r"(?s)<!--.*?-->").unwrap().replace_all(body, "");
    let no_tags = regex::Regex::new(r"</?[A-Za-z][^>]*>").unwrap().replace_all(&no_comments, "");
    let lf = no_tags.replace("\r\n", "\n");
    regex::Regex::new(r"\n{3,}").unwrap().replace_all(&lf, "\n\n").trim().to_string()
}

/// The Codex versions to ask GitHub for, newest first: `to` itself, then each x.N.0 below it down to just
/// above `from` (GitHub has no cheap "releases between" query; patch releases in between are not listed).
/// At most `max`.
pub fn codex_candidates(from: Option<&str>, to: &str, max: usize) -> Vec<String> {
    let to = bare(to).split('-').next().unwrap_or("").to_string();
    let mut out = vec![to.clone()];
    let p: Vec<u64> = to.split('.').map(|x| x.parse().unwrap_or(0)).collect();
    if let (Some(f), [major, minor, _]) = (from, p.as_slice()) {
        let mut m = *minor;
        while m > 0 && out.len() < max {
            m -= 1;
            let v = format!("{major}.{m}.0");
            if !in_range(&v, Some(f), &to) {
                break;
            }
            out.push(v);
        }
    }
    out.truncate(max);
    out
}

/// One GitHub release JSON → a notes section, or None for a pre-release or a release with no tag.
pub fn codex_section(release: &Value) -> Option<Value> {
    if release["prerelease"] == json!(true) || release["draft"] == json!(true) {
        return None;
    }
    let tag = release["tag_name"].as_str()?;
    let v = bare(tag).to_string();
    if v.contains('-') {
        return None;
    }
    let url = release["html_url"].as_str().map(String::from).unwrap_or_else(|| format!("{CODEX_RELEASES_PAGE}/tag/{tag}"));
    Some(json!({ "version": v, "url": url, "markdown": strip_html(release["body"].as_str().unwrap_or("")) }))
}

/// The official page the popup's "View full changelog" opens.
pub fn page_url(engine: &str, to: &str) -> String {
    match engine {
        "claude" => CLAUDE_CHANGELOG_PAGE.into(),
        _ => format!("{CODEX_RELEASES_PAGE}/tag/rust-v{}", bare(to)),
    }
}
// ─────────────────────────────────────────────────────────

// ───── Seen versions ────────────────────────────────────────────────────
/// engine-versions.json: the version each engine last ran on this PC, and the What's new entry the last
/// change left: { seen: { claude: "2.1.310" }, news: { claude: { from, to, shown } } }.
#[derive(Default, Clone)]
pub struct Seen {
    pub doc: Value,
}

impl Seen {
    pub fn parse(text: &str) -> Seen {
        let v: Value = serde_json::from_str(text).unwrap_or(Value::Null);
        Seen { doc: if v.is_object() { v } else { json!({}) } }
    }

    pub fn news(&self) -> Value {
        let n = &self.doc["news"];
        if n.is_object() {
            n.clone()
        } else {
            json!({})
        }
    }

    /// A probe found `version` for `engine`. The first version ever seen is only recorded (no news); a newer
    /// one leaves an unshown news entry from the previous version. Returns the new entry when one was made.
    /// An older version (a rollback) is recorded with no news.
    pub fn observe(&mut self, engine: &str, version: &str) -> Option<Value> {
        if version.is_empty() {
            return None;
        }
        if !self.doc.is_object() {
            self.doc = json!({});
        }
        let last = self.doc["seen"][engine].as_str().map(String::from);
        if last.as_deref() == Some(version) {
            return None;
        }
        if !self.doc["seen"].is_object() {
            self.doc["seen"] = json!({});
        }
        self.doc["seen"][engine] = json!(version);
        let from = last.filter(|l| cmp_version(version, l) > 0)?;
        let entry = json!({ "from": from, "to": version, "shown": false });
        if !self.doc["news"].is_object() {
            self.doc["news"] = json!({});
        }
        self.doc["news"][engine] = entry.clone();
        Some(entry)
    }

    /// The page showed this engine's What's new; it does not pop up again.
    pub fn mark_shown(&mut self, engine: &str) -> bool {
        let e = &mut self.doc["news"][engine];
        if e.is_object() && e["shown"] != json!(true) {
            e["shown"] = json!(true);
            return true;
        }
        false
    }
}
// ─────────────────────────────────────────────────────────

// ───── Fetching ────────────────────────────────────────────────────
/// Where notes come from; the tests point these at a local server.
#[derive(Clone)]
pub struct Sources {
    pub claude_raw: String,
    pub codex_api: String,
}

impl Default for Sources {
    fn default() -> Self {
        Sources { claude_raw: CLAUDE_CHANGELOG_RAW.into(), codex_api: CODEX_RELEASES_API.into() }
    }
}

async fn get_text(http: &reqwest::Client, url: &str, range: Option<&str>) -> Result<(String, bool), String> {
    let mut rq = http.get(url).timeout(Duration::from_secs(30));
    if let Some(r) = range {
        // A range of a gzipped body is a cut gzip stream that cannot be decoded (GitHub gzips CHANGELOG.md,
        // and once the compressed file outgrew the range every read failed), so the range asks for plain bytes.
        rq = rq.header(reqwest::header::RANGE, r).header(reqwest::header::ACCEPT_ENCODING, "identity");
    }
    let r = rq.send().await.map_err(|e| format!("Could not reach {url}: {e}"))?;
    let partial = r.status().as_u16() == 206;
    if !r.status().is_success() {
        return Err(format!("HTTP {} for {url}", r.status().as_u16()));
    }
    Ok((r.text().await.map_err(|e| e.to_string())?, partial))
}

async fn claude_notes(http: &reqwest::Client, src: &Sources, from: Option<&str>, to: &str) -> Result<(Vec<Value>, bool), String> {
    // A failed ranged read falls back to the whole file rather than failing the notes.
    let text = match get_text(http, &src.claude_raw, Some(CLAUDE_RANGE)).await {
        Ok((text, partial)) if !partial || claude_complete(&text, from, to) => text,
        _ => get_text(http, &src.claude_raw, None).await?.0,
    };
    Ok(claude_sections(&text, from, to, MAX_CLAUDE_VERSIONS))
}

async fn codex_notes(http: &reqwest::Client, src: &Sources, from: Option<&str>, to: &str) -> Result<(Vec<Value>, bool), String> {
    let wanted = codex_candidates(from, to, MAX_CODEX_VERSIONS);
    let mut out = Vec::new();
    for (i, v) in wanted.iter().enumerate() {
        let url = format!("{}/rust-v{v}", src.codex_api);
        let r = http.get(&url).header(reqwest::header::ACCEPT, "application/vnd.github+json").timeout(Duration::from_secs(30)).send().await;
        match r {
            Ok(r) if r.status().is_success() => {
                if let Some(s) = r.json::<Value>().await.ok().as_ref().and_then(codex_section) {
                    out.push(s);
                }
            }
            Ok(r) if r.status().as_u16() == 404 => {} // no such minor release
            Ok(r) => {
                let e = format!("HTTP {} for {url}", r.status().as_u16());
                if i == 0 {
                    return Err(e);
                }
                break; // rate limit or outage: keep what came back
            }
            Err(e) => {
                if i == 0 {
                    return Err(format!("Could not reach {url}: {e}"));
                }
                break;
            }
        }
    }
    Ok((out, from.is_some() && wanted.len() == MAX_CODEX_VERSIONS))
}

/// { ok, engine, from, to, url, versions: [{ version, url, markdown }], more, error? }. A failed fetch still
/// carries the official url, so the page can show the link.
pub async fn fetch(http: &reqwest::Client, src: &Sources, engine: &str, from: Option<&str>, to: &str) -> Value {
    let res = match engine {
        "claude" => claude_notes(http, src, from, to).await,
        "codex" => codex_notes(http, src, from, to).await,
        _ => Err(format!("Unknown engine: {engine}")),
    };
    let mut v = json!({ "engine": engine, "from": from, "to": to, "url": page_url(engine, to) });
    match res {
        Ok((versions, more)) => {
            v["ok"] = json!(true);
            v["versions"] = json!(versions);
            v["more"] = json!(more);
        }
        Err(e) => {
            v["ok"] = json!(false);
            v["versions"] = json!([]);
            v["error"] = json!(e);
        }
    }
    v
}

/// The last notes answer for an engine, on disk: engine-notes-<engine>.json.
pub fn cache_file(dir: &std::path::Path, engine: &str) -> PathBuf {
    dir.join(format!("engine-notes-{engine}.json"))
}

/// The cached answer when it is for the same (from, to) and was a success.
pub fn cached(dir: &std::path::Path, engine: &str, from: Option<&str>, to: &str) -> Option<Value> {
    let v: Value = serde_json::from_str(&std::fs::read_to_string(cache_file(dir, engine)).ok()?).ok()?;
    (v["ok"] == json!(true) && v["to"].as_str() == Some(to) && v["from"].as_str() == from).then_some(v)
}
// ─────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    const LOG: &str = "# Changelog\n\n## 2.1.330\n\n- Fixed freezing after compacting\n- [VSCode] Added a thing\n\n## 2.1.329\n\n- Changed A\n\n## 2.1.328\n\n- Improved B\n\n## 2.1.310\n\n- Old\n\n## 2.1.309\n\n- Older\n";

    #[test]
    fn claude_sections_take_newer_than_from_up_to_and_including_to_newest_first() {
        let (s, more) = claude_sections(LOG, Some("2.1.310"), "2.1.330", 15);
        let vs: Vec<&str> = s.iter().map(|x| x["version"].as_str().unwrap()).collect();
        assert_eq!(vs, ["2.1.330", "2.1.329", "2.1.328"]);
        assert!(!more);
        assert_eq!(s[0]["markdown"], "- Fixed freezing after compacting\n- [VSCode] Added a thing");
        assert_eq!(s[0]["url"], CLAUDE_CHANGELOG_PAGE);
        // to below the newest heading: the newer ones are left out.
        let (s, _) = claude_sections(LOG, Some("2.1.310"), "2.1.329", 15);
        assert_eq!(s.len(), 2);
        // No from: only the `to` section.
        let (s, _) = claude_sections(LOG, None, "2.1.310", 15);
        assert_eq!(s.len(), 1);
        assert_eq!(s[0]["markdown"], "- Old");
    }

    #[test]
    fn claude_sections_cap_and_say_more() {
        let (s, more) = claude_sections(LOG, Some("2.1.309"), "2.1.330", 2);
        assert_eq!(s.len(), 2);
        assert!(more);
    }

    #[test]
    fn a_partial_changelog_is_complete_only_when_it_reaches_from() {
        let top = "## 2.1.330\n\n- a\n\n## 2.1.329\n\n- b";
        assert!(!claude_complete(top, Some("2.1.310"), "2.1.330"));
        assert!(claude_complete(LOG, Some("2.1.310"), "2.1.330"));
        assert!(claude_complete(top, None, "2.1.330"));
        assert!(!claude_complete(top, None, "2.1.329"));
    }

    #[test]
    fn codex_candidates_walk_minors_down_to_from() {
        assert_eq!(codex_candidates(Some("0.170.0"), "0.173.0", 10), ["0.173.0", "0.172.0", "0.171.0"]);
        assert_eq!(codex_candidates(Some("0.172.3"), "0.173.0", 10), ["0.173.0"]);
        assert_eq!(codex_candidates(None, "rust-v0.171.0", 10), ["0.171.0"]);
        assert_eq!(codex_candidates(Some("0.100.0"), "0.173.0", 3), ["0.173.0", "0.172.0", "0.171.0"]);
    }

    #[test]
    fn codex_sections_skip_prereleases_and_strip_html() {
        let pre = json!({ "tag_name": "rust-v0.173.0-alpha.4", "prerelease": true, "body": "x" });
        assert!(codex_section(&pre).is_none());
        let alpha_tag = json!({ "tag_name": "rust-v0.173.0-alpha.4", "prerelease": false, "body": "x" });
        assert!(codex_section(&alpha_tag).is_none());
        let ok = json!({
            "tag_name": "rust-v0.171.0", "prerelease": false, "html_url": "https://github.com/openai/codex/releases/tag/rust-v0.171.0",
            "body": "## New Features\r\n\r\n- Sol <b>model</b> (#62106)\r\n<!-- hidden -->\r\n\r\n\r\n\r\n<details><summary>Changelog</summary>\r\n\r\n- y\r\n</details>"
        });
        let s = codex_section(&ok).unwrap();
        assert_eq!(s["version"], "0.171.0");
        assert_eq!(s["url"], "https://github.com/openai/codex/releases/tag/rust-v0.171.0");
        assert_eq!(s["markdown"], "## New Features\n\n- Sol model (#62106)\n\nChangelog\n\n- y");
    }

    #[test]
    fn the_first_version_is_recorded_silently_and_a_newer_one_leaves_news_once() {
        let mut s = Seen::parse("");
        assert!(s.observe("claude", "2.1.310").is_none());
        assert!(s.observe("claude", "2.1.310").is_none());
        let e = s.observe("claude", "2.1.330").unwrap();
        assert_eq!(e, json!({ "from": "2.1.310", "to": "2.1.330", "shown": false }));
        assert_eq!(s.news()["claude"]["shown"], false);
        assert!(s.mark_shown("claude"));
        assert!(!s.mark_shown("claude"));
        assert!(!s.mark_shown("codex"));
        // A rollback is recorded with no news; the shown entry stays for Settings → What's new.
        assert!(s.observe("claude", "2.1.320").is_none());
        assert_eq!(s.doc["seen"]["claude"], "2.1.320");
        assert_eq!(s.news()["claude"]["to"], "2.1.330");
        // Survives a save and reload.
        let back = Seen::parse(&s.doc.to_string());
        assert_eq!(back.doc["seen"]["claude"], "2.1.320");
        assert!(Seen::parse("{ broken").news().as_object().unwrap().is_empty());
    }

    /// A local HTTP server: `route(path, range)` → (status, body).
    async fn serve(route: fn(&str, bool) -> (u16, String)) -> String {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 65536];
                    let n = s.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let path = req.split_whitespace().nth(1).unwrap_or("").to_string();
                    let range = req.to_lowercase().contains("\r\nrange:");
                    let (status, body) = route(&path, range);
                    let r = format!("HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                    let _ = s.write_all(r.as_bytes()).await;
                });
            }
        });
        format!("http://127.0.0.1:{port}")
    }

    #[tokio::test]
    async fn claude_notes_refetch_the_whole_file_when_the_range_stops_short() {
        let base = serve(|_, range| if range { (206, "## 2.1.330\n\n- a\n".into()) } else { (200, LOG.into()) }).await;
        let src = Sources { claude_raw: format!("{base}/CHANGELOG.md"), codex_api: String::new() };
        let v = fetch(&reqwest::Client::new(), &src, "claude", Some("2.1.310"), "2.1.330").await;
        assert_eq!(v["ok"], true);
        assert_eq!(v["versions"].as_array().unwrap().len(), 3);
        assert_eq!(v["url"], CLAUDE_CHANGELOG_PAGE);
    }

    #[tokio::test]
    async fn claude_notes_fall_back_to_the_whole_file_when_the_range_fails() {
        let base = serve(|_, range| if range { (500, "x".into()) } else { (200, LOG.into()) }).await;
        let src = Sources { claude_raw: format!("{base}/CHANGELOG.md"), codex_api: String::new() };
        let v = fetch(&reqwest::Client::new(), &src, "claude", Some("2.1.310"), "2.1.330").await;
        assert_eq!(v["ok"], true);
        assert_eq!(v["versions"].as_array().unwrap().len(), 3);
    }

    #[tokio::test]
    async fn codex_notes_skip_missing_minors_and_failures_keep_the_link() {
        let base = serve(|path, _| match path {
            "/tags/rust-v0.173.0" => (200, json!({ "tag_name": "rust-v0.173.0", "prerelease": false, "body": "- new" }).to_string()),
            "/tags/rust-v0.171.0" => (200, json!({ "tag_name": "rust-v0.171.0", "prerelease": false, "body": "- mid" }).to_string()),
            _ => (404, "{}".into()),
        })
        .await;
        let src = Sources { claude_raw: String::new(), codex_api: format!("{base}/tags") };
        let http = reqwest::Client::new();
        let v = fetch(&http, &src, "codex", Some("0.170.0"), "0.173.0").await;
        assert_eq!(v["ok"], true);
        let vs: Vec<&str> = v["versions"].as_array().unwrap().iter().map(|x| x["version"].as_str().unwrap()).collect();
        assert_eq!(vs, ["0.173.0", "0.171.0"]);
        assert_eq!(v["url"], "https://github.com/openai/codex/releases/tag/rust-v0.173.0");

        let down = Sources { claude_raw: format!("{base}/nope"), codex_api: format!("{base}/nope") };
        let v = fetch(&http, &down, "claude", Some("2.1.310"), "2.1.330").await;
        assert_eq!(v["ok"], false);
        assert_eq!(v["url"], CLAUDE_CHANGELOG_PAGE);
        assert!(v["error"].as_str().unwrap().contains("404"));
    }

    #[test]
    fn the_cache_answers_only_the_same_change() {
        let d = tempfile::tempdir().unwrap();
        let v = json!({ "ok": true, "engine": "claude", "from": "2.1.310", "to": "2.1.330", "versions": [] });
        std::fs::write(cache_file(d.path(), "claude"), v.to_string()).unwrap();
        assert!(cached(d.path(), "claude", Some("2.1.310"), "2.1.330").is_some());
        assert!(cached(d.path(), "claude", None, "2.1.330").is_none());
        assert!(cached(d.path(), "claude", Some("2.1.310"), "2.1.331").is_none());
        assert!(cached(d.path(), "codex", Some("2.1.310"), "2.1.330").is_none());
    }
}

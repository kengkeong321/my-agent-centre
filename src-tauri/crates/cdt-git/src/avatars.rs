//! Port of main/avatars.js. Avatars: GitHub profile pictures for the GitHub tab, looked up by commit email
//! the way GitHub Desktop does (no sign-in needed). The page's CSP allows only data: images, so pictures
//! are fetched here and handed over as data: URLs. Pictures are cached on disk for a week; failures are
//! remembered for an hour so an unknown email is not asked about on every redraw.
use crate::fetch::{with_timeout, Fetch, Request};
use crate::js::{self, NULL};
use base64::Engine as _;
use cdt_core::CallResult;
use futures_util::future::{join_all, BoxFuture, FutureExt, Shared};
use regex::Regex;
use serde_json::{json, Map, Value};
use sha1::{Digest, Sha1};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime};

const SIZE: f64 = 64.0;
const TIMEOUT_MS: u64 = 10 * 1000;
const PARALLEL: usize = 4;
const MAX_BYTES: usize = 512 * 1024;
const DISK_TTL: Duration = Duration::from_secs(7 * 24 * 60 * 60);
const FAIL_TTL: Duration = Duration::from_secs(60 * 60);
const MAX_PER_CALL: usize = 200;
/// The picture types kept on disk: ext -> MIME, from the shared map (cdt_core::file_types).
const AVATAR_EXTS: [&str; 4] = ["png", "jpg", "gif", "webp"];
fn mime(ext: &str) -> &'static str {
    cdt_core::file_types::mime(ext).unwrap_or("application/octet-stream")
}
fn ext_of_type(t: &str) -> Option<&'static str> {
    AVATAR_EXTS.iter().copied().find(|e| mime(e) == t)
}

fn norm(e: &str) -> String {
    e.trim().to_lowercase()
}

static LOGIN_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^(?:([0-9]+)\+)?([a-z0-9](?:[a-z0-9-]{0,38}))@users\.noreply\.github\.com$").expect("static regex"));
static ID_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^([0-9]+)\+[^@]+@users\.noreply\.github\.com$").expect("static regex"));

/// The GitHub login in a noreply address (12345+login@ or login@users.noreply.github.com), else None.
pub fn login_of(email: &str) -> Option<String> {
    LOGIN_RE.captures(&norm(email)).map(|m| m[2].to_string())
}

/// The picture's URL for an email. Noreply addresses map straight to the account; any other address goes
/// through GitHub's lookup by email, which answers the account's picture or a generated one.
/// size: None is 64.
pub fn avatar_url(email: &str, size: Option<&Value>) -> Option<String> {
    let e = norm(email);
    if e.is_empty() || !e.contains('@') {
        return None;
    }
    let n = size.map(|s| js::number(Some(s))).unwrap_or(SIZE);
    let n = if n.is_nan() || n == 0.0 { SIZE } else { n };
    let s = js::num_str(16f64.max(460f64.min(n)));
    if let Some(m) = ID_RE.captures(&e) {
        return Some(format!("https://avatars.githubusercontent.com/u/{}?s={s}&v=4", &m[1]));
    }
    if let Some(login) = login_of(&e) {
        return Some(format!("https://github.com/{login}.png?size={s}"));
    }
    Some(format!("https://avatars.githubusercontent.com/u/e?email={}&s={s}", js::encode_uri_component(&e)))
}

type Load = Shared<BoxFuture<'static, Option<String>>>;

struct Inner {
    dir: PathBuf,
    fetch: Fetch,
    mem: Mutex<HashMap<String, String>>,       // email -> data URL
    failed: Mutex<HashMap<String, Instant>>,   // email -> time it failed
    inflight: Mutex<HashMap<String, Load>>,    // email -> its load
    slots: tokio::sync::Semaphore,             // at most PARALLEL downloads, first come first served
}

#[derive(Clone)]
pub struct Avatars(Arc<Inner>);

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl Avatars {
    /// dir: the disk cache folder (userData/avatars). fetch: the network (crate::fetch::net_fetch); tests
    /// pass their own.
    pub fn new(dir: impl Into<PathBuf>, fetch: Fetch) -> Self {
        Avatars(Arc::new(Inner {
            dir: dir.into(),
            fetch,
            mem: Mutex::default(),
            failed: Mutex::default(),
            inflight: Mutex::default(),
            slots: tokio::sync::Semaphore::new(PARALLEL),
        }))
    }

    /// { [email]: dataUrl | null } for up to 200 emails.
    pub async fn get(&self, emails: &Value) -> Value {
        let mut list: Vec<String> = Vec::new();
        for e in js::array(Some(emails)) {
            let n = norm(&js::string(e));
            if n.contains('@') && !list.contains(&n) {
                list.push(n);
            }
        }
        list.truncate(MAX_PER_CALL);
        let got = join_all(list.iter().map(|e| self.one(e))).await;
        let mut out = Map::new();
        for (e, v) in list.into_iter().zip(got) {
            out.insert(e, v.map(Value::String).unwrap_or(Value::Null));
        }
        Value::Object(out)
    }

    /// The GitHub tab's request: { ok, map } where map is get(emails).
    pub async fn lookup(&self, emails: &Value) -> Value {
        json!({ "ok": true, "map": self.get(emails).await })
    }

    fn one(&self, email: &str) -> Load {
        if let Some(v) = lock(&self.0.mem).get(email) {
            let v = v.clone();
            return async move { Some(v) }.boxed().shared();
        }
        if let Some(f) = lock(&self.0.failed).get(email) {
            if f.elapsed() < FAIL_TTL {
                return async { None }.boxed().shared();
            }
        }
        let mut inflight = lock(&self.0.inflight);
        if let Some(p) = inflight.get(email) {
            return p.clone();
        }
        let inner = self.0.clone();
        let e = email.to_string();
        let p = async move {
            let v = load(&inner, &e).await;
            lock(&inner.inflight).remove(&e);
            match &v {
                Some(v) => {
                    lock(&inner.mem).insert(e.clone(), v.clone());
                    lock(&inner.failed).remove(&e);
                }
                None => {
                    lock(&inner.failed).insert(e.clone(), Instant::now());
                }
            }
            v
        }
        .boxed()
        .shared();
        inflight.insert(email.to_string(), p.clone());
        p
    }

    /// The page's channel git:avatars (main/ipc.js: Avatars.lookup). name: 'git:avatars' or 'avatars'.
    pub async fn call(&self, name: &str, args: &[Value], _window: &str) -> CallResult {
        match name.strip_prefix("git:").unwrap_or(name) {
            "avatars" | "lookup" => Ok(self.lookup(args.first().unwrap_or(&NULL)).await),
            other => Err(format!("No handler registered for 'git:{other}'")),
        }
    }
}

async fn load(inner: &Inner, email: &str) -> Option<String> {
    let base = inner.dir.join(format!("{:x}", Sha1::digest(email.as_bytes())));
    let file = |ext: &str| PathBuf::from(format!("{}.{ext}", base.to_string_lossy()));
    for ext in AVATAR_EXTS {
        let Ok(st) = tokio::fs::metadata(file(ext)).await else { continue };
        let fresh = st.modified().ok().and_then(|m| SystemTime::now().duration_since(m).ok()).map(|age| age < DISK_TTL).unwrap_or(true);
        if fresh {
            if let Ok(b) = tokio::fs::read(file(ext)).await {
                return Some(format!("data:{};base64,{}", mime(ext), base64::engine::general_purpose::STANDARD.encode(b)));
            }
        }
    }
    let url = avatar_url(email, None)?;
    let (t, buf) = {
        let _slot = inner.slots.acquire().await.ok()?;
        download(inner, &url).await?
    };
    // The cache is optional.
    if tokio::fs::create_dir_all(&inner.dir).await.is_ok() {
        for ext in AVATAR_EXTS {
            let _ = tokio::fs::remove_file(file(ext)).await;
        }
        if let Some(ext) = ext_of_type(&t) {
            let _ = tokio::fs::write(file(ext), &buf).await;
        }
    }
    Some(format!("data:{t};base64,{}", base64::engine::general_purpose::STANDARD.encode(buf)))
}

async fn download(inner: &Inner, url: &str) -> Option<(String, Vec<u8>)> {
    let r = with_timeout(&inner.fetch, Request::get(url, &[("Accept", "image/*")]), TIMEOUT_MS).await.ok()?;
    if !r.ok() {
        return None;
    }
    let t = r.header("content-type").unwrap_or("").split(';').next().unwrap_or("").trim().to_lowercase();
    ext_of_type(&t)?;
    if r.body.is_empty() || r.body.len() > MAX_BYTES {
        return None;
    }
    Some((t, r.body))
}

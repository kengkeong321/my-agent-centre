//! Downloads for the setup: straight to disk, picked up where a bad connection left them, checked before use.
use futures_util::StreamExt;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use serde_json::Value;
use sha2::Digest;
use std::io::Write;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// A connection that gets no data for this long has died.
const IDLE: Duration = Duration::from_secs(30);
/// One under SLOW bytes a second over WATCH is dropped for a new one.
const WATCH: Duration = Duration::from_secs(15);
const SLOW: u64 = 150_000;
/// Connections in a row that bring less than KEPT bytes before the download is given up.
const TRIES: u64 = 6;
const KEPT: u64 = 1_000_000;
const UNPACK: Duration = Duration::from_secs(30 * 60);

/// What a download must match. Android's package list has SHA-1 only.
#[derive(Debug, Clone, PartialEq)]
pub enum Sum {
    Sha256(String),
    Sha1(String),
    /// No published checksum: the caller checks the file's signature instead.
    Signature,
}

pub type Say<'a> = &'a (dyn Fn(&str) + Send + Sync);

pub struct Http(reqwest::Client);

impl Default for Http {
    fn default() -> Self {
        Http(reqwest::Client::builder().user_agent("Dev-Tool").connect_timeout(Duration::from_secs(15)).dns_resolver(Arc::new(Rotate::default())).build().unwrap_or_default())
    }
}

impl Http {
    pub async fn text(&self, url: &str) -> Result<String, String> {
        let r = self.0.get(url).timeout(Duration::from_secs(60)).send().await.map_err(|e| format!("{url} could not be reached: {e}"))?;
        if !r.status().is_success() {
            return Err(format!("{url} answered HTTP {}", r.status().as_u16()));
        }
        r.text().await.map_err(|e| e.to_string())
    }

    pub async fn json(&self, url: &str) -> Result<Value, String> {
        serde_json::from_str(&self.text(url).await?).map_err(|_| format!("{url} gave an unexpected answer."))
    }

    /// Saves `url` in `to`, saying every tenth done. A file that does not match `sum` is deleted. A connection
    /// that dies or crawls is dropped and the download goes on from there on a new one.
    pub async fn file(&self, url: &str, to: &Path, sum: &Sum, say: Say<'_>) -> Result<(), String> {
        let mut d = Part { file: std::fs::File::create(to).map_err(|e| format!("Could not save the download: {e}"))?, got: 0, total: 0, shown: 0 };
        let mut failed = 0;
        loop {
            let from = d.got;
            match self.some(url, &mut d, say).await {
                Ok(true) => break,
                Ok(false) => {} // slow: a new connection may reach a faster server
                Err(Stop::Final(e)) => return Err(e),
                Err(Stop::Again(_)) if d.got >= from + KEPT => failed = 0,
                Err(Stop::Again(e)) => {
                    failed += 1;
                    if failed == TRIES {
                        return Err(e);
                    }
                    tokio::time::sleep(Duration::from_secs(failed)).await;
                }
            }
        }
        drop(d);
        if !matches(to, sum)? {
            let _ = std::fs::remove_file(to);
            return Err("The download did not match its published checksum, so it was not used.".into());
        }
        Ok(())
    }

    /// One connection's worth of `url`, from where `d` stands. true: all of it is there; false: too slow.
    async fn some(&self, url: &str, d: &mut Part, say: Say<'_>) -> Result<bool, Stop> {
        let again = |e: String| Stop::Again(format!("Download failed: {e}"));
        let mut req = self.0.get(url);
        if d.got > 0 {
            req = req.header("Range", format!("bytes={}-", d.got));
        }
        let r = tokio::time::timeout(IDLE, req.send()).await.map_err(|_| again("no answer".into()))?.map_err(|e| again(e.to_string()))?;
        let code = r.status().as_u16();
        if code >= 500 || code == 429 {
            return Err(again(format!("HTTP {code} for {url}")));
        }
        if !r.status().is_success() {
            return Err(Stop::Final(format!("Download failed: HTTP {code} for {url}")));
        }
        if d.got > 0 && code != 206 {
            // This server cannot go on from the middle.
            d.restart().map_err(Stop::Final)?;
        }
        if d.total == 0 {
            d.total = r.content_length().unwrap_or(0);
        }
        let resumes = code == 206 || r.headers().get("accept-ranges").is_some_and(|v| v == "bytes");
        let mut body = r.bytes_stream();
        let (mut since, mut mark) = (Instant::now(), d.got);
        loop {
            let Some(chunk) = tokio::time::timeout(IDLE, body.next()).await.map_err(|_| again("the connection stalled".into()))? else {
                return if d.got >= d.total { Ok(true) } else { Err(again("the connection was closed".into())) };
            };
            d.add(&chunk.map_err(|e| again(e.to_string()))?, say).map_err(Stop::Final)?;
            if since.elapsed() >= WATCH {
                if d.got - mark < SLOW * since.elapsed().as_secs() && resumes {
                    return Ok(false);
                }
                (since, mark) = (Instant::now(), d.got);
            }
        }
    }
}

enum Stop {
    /// Worth another connection.
    Again(String),
    Final(String),
}

/// A download on its way to disk.
struct Part {
    file: std::fs::File,
    got: u64,
    total: u64,
    shown: u64,
}

impl Part {
    fn add(&mut self, chunk: &[u8], say: Say<'_>) -> Result<(), String> {
        self.file.write_all(chunk).map_err(|e| format!("Could not save the download: {e}"))?;
        self.got += chunk.len() as u64;
        if self.total > 0 && self.got * 10 / self.total > self.shown {
            self.shown = self.got * 10 / self.total;
            say(&format!("  {}% of {} MB", self.shown * 10, self.total.div_ceil(1_000_000)));
        }
        Ok(())
    }

    fn restart(&mut self) -> Result<(), String> {
        use std::io::Seek;
        (self.got, self.total, self.shown) = (0, 0, 0);
        self.file.rewind().and_then(|_| self.file.set_len(0)).map_err(|e| format!("Could not save the download: {e}"))
    }
}

fn matches(file: &Path, sum: &Sum) -> Result<bool, String> {
    fn hash<H: Digest + Write>(file: &Path) -> std::io::Result<String>
    where
        sha2::digest::Output<H>: std::fmt::LowerHex,
    {
        let mut h = H::new();
        std::io::copy(&mut std::fs::File::open(file)?, &mut h)?;
        Ok(format!("{:x}", h.finalize()))
    }
    let got = match sum {
        Sum::Sha256(w) => hash::<sha2::Sha256>(file).map(|h| h == w.to_lowercase()),
        Sum::Sha1(w) => hash::<sha1::Sha1>(file).map(|h| h == w.to_lowercase()),
        Sum::Signature => Ok(true),
    };
    got.map_err(|e| format!("Could not read the download: {e}"))
}

/// A host's addresses, starting one further on each time: release servers differ a lot in speed, and a new
/// connection only helps when it reaches another one.
#[derive(Default)]
struct Rotate(Arc<AtomicUsize>);

impl Resolve for Rotate {
    fn resolve(&self, name: Name) -> Resolving {
        let n = self.0.fetch_add(1, Ordering::Relaxed);
        Box::pin(async move {
            let mut a: Vec<SocketAddr> = tokio::net::lookup_host((name.as_str(), 0)).await?.collect();
            let by = n % a.len().max(1);
            a.rotate_left(by);
            Ok(Box::new(a.into_iter()) as Addrs)
        })
    }
}

/// A folder under %TEMP% that goes away with the value.
pub struct Temp(pub PathBuf);

impl Temp {
    pub fn new() -> Result<Temp, String> {
        let d = std::env::temp_dir().join(format!("dt-setup-{:08x}", rand::random::<u32>()));
        std::fs::create_dir_all(&d).map_err(|e| format!("Could not create a download folder: {e}"))?;
        Ok(Temp(d))
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Unpacks a zip that holds one top folder, and that folder becomes `dest`. It is unpacked beside `dest` and
/// renamed at the end, so a setup that stops half way leaves no half tool behind. `dest` must not exist.
pub async fn unpack(zip: &Path, dest: &Path) -> Result<(), String> {
    if dest.exists() {
        return Err(format!("{} already exists but is not complete. Delete or rename it, then run this setup again.", dest.display()));
    }
    let parent = dest.parent().ok_or("No folder to install in.")?;
    std::fs::create_dir_all(parent).map_err(|e| format!("Could not create {}: {e}", parent.display()))?;
    let part = parent.join(format!(".dt-part-{:08x}", rand::random::<u32>()));
    std::fs::create_dir_all(&part).map_err(|e| format!("Could not create {}: {e}", part.display()))?;
    let res = unpack_in(zip, &part, dest).await;
    let _ = std::fs::remove_dir_all(&part);
    res
}

async fn unpack_in(zip: &Path, part: &Path, dest: &Path) -> Result<(), String> {
    // Windows' own tar by full path: Git's tar, earlier on some PATHs, cannot read a zip.
    let tar = std::env::var_os("SystemRoot").map(|r| PathBuf::from(r).join("System32").join("tar.exe")).filter(|t| t.is_file()).unwrap_or_else(|| "tar".into());
    let mut c = dt_core::proc::command(tar);
    c.arg("-xf").arg(zip).arg("-C").arg(part).stdin(std::process::Stdio::null()).kill_on_drop(true);
    let o = tokio::time::timeout(UNPACK, c.output()).await.map_err(|_| "Unpacking did not finish in 30 minutes.".to_string())?.map_err(|e| format!("Could not unpack: {e}"))?;
    if !o.status.success() {
        return Err(format!("Could not unpack: {}", String::from_utf8_lossy(&o.stderr).lines().last().unwrap_or("tar failed")));
    }
    let tops: Vec<PathBuf> = std::fs::read_dir(part).map_err(|e| e.to_string())?.flatten().map(|e| e.path()).collect();
    let [top] = tops.as_slice() else { return Err("The download is not laid out as expected.".into()) };
    // A virus scanner may still hold the new files for a moment.
    for wait in [0, 1, 3, 10] {
        tokio::time::sleep(Duration::from_secs(wait)).await;
        if std::fs::rename(top, dest).is_ok() {
            return Ok(());
        }
    }
    std::fs::rename(top, dest).map_err(|e| format!("Could not move it to {}: {e}", dest.display()))
}

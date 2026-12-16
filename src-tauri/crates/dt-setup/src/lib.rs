//! The tools Dev Tool works with, installed in one go by its own setup: DevTool-Setup.exe copies the app,
//! then runs `dev-tool.exe --setup-tools [--vscode]` and shows what this prints (installer/tools.nsh).
//!
//! Git, Claude Code, Codex, Node.js, Python, scrcpy, Java, Flutter and the Android SDK; VS Code only when
//! its box was ticked. Everything goes in the user's own folders, so Windows asks for no admin rights. A tool
//! the PC already has is left as it is. One that fails is reported and the next one starts: the app itself is
//! installed by then, and running the setup again installs only what is missing.
//!
//! Every download comes from its maker over HTTPS and must match the maker's published checksum or carry its
//! Authenticode signature before it is used. Claude Code, Codex and VS Code use the app's own installers
//! (dt-claude's engines and vscode). The setup's tools page says that going on accepts the Android SDK licence.
pub mod env;
mod fetch;
mod lists;

use dt_claude::engines::{resolve_codex, signed_by, Engines};
use dt_claude::{claude::resolve_claude, vscode};
use dt_core::{dirs, Emit};
use fetch::{unpack, Http, Say, Sum, Temp};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const NODE_DIST: &str = "https://nodejs.org/dist";
const PYTHON_FTP: &str = "https://www.python.org/ftp/python";
/// One behind the newest series: packages with compiled parts are ready for it.
const PYTHON_SERIES: &str = "3.14";
const JAVA_ZIP: &str = "https://aka.ms/download-jdk/microsoft-jdk-21-windows-x64.zip";
/// The oldest Java that Android's tools and Gradle run on.
const JAVA_MIN: u32 = 17;
const FLUTTER_RELEASES: &str = "https://storage.googleapis.com/flutter_infra_release/releases/releases_windows.json";
const ANDROID_REPO: &str = "https://dl.google.com/android/repository";
const FLUTTER_FREE_GB: u64 = 8;
const ANDROID_FREE_GB: u64 = 3;
const SETUP_WAIT: Duration = Duration::from_secs(20 * 60);

// ───── Run ────────────────────────────────────────────────────
/// Where the tools go. keep false (tests) installs them whatever the PC has and leaves the registry alone.
struct Places {
    programs: PathBuf,
    flutter: PathBuf,
    android: PathBuf,
    keep: bool,
}

impl Places {
    /// Flutter and the Android NDK do not work under a path with spaces, so both stay out of a user folder
    /// that has one. The app looks for the SDK in ANDROID_HOME, then %LOCALAPPDATA%\Android\Sdk.
    fn of_this_pc() -> Places {
        let drive = PathBuf::from(format!("{}\\", std::env::var("SystemDrive").unwrap_or_else(|_| "C:".into())));
        let local = dirs::local_app_data();
        let android = if plain(&local) { local.join("Android").join("Sdk") } else { drive.join("Android").join("Sdk") };
        Places { programs: local.join("Programs"), flutter: drive.join("src").join("flutter"), android, keep: true }
    }
}

/// No spaces and only ASCII.
fn plain(p: &Path) -> bool {
    p.to_string_lossy().chars().all(|c| c.is_ascii_graphic())
}

enum Done {
    Had,
    Installed,
}
type Step = Result<Done, String>;

/// Runs the whole list; gives the process's exit code: 0, or 1 when a tool was not installed.
pub fn run(with_vscode: bool) -> i32 {
    env::refresh();
    match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
        Ok(rt) => rt.block_on(all(with_vscode)),
        Err(e) => {
            say(&format!("Could not start: {e}"));
            1
        }
    }
}

async fn all(with_vscode: bool) -> i32 {
    let s = Setup { http: Http::default(), at: Places::of_this_pc(), say: &say };
    let mut failed: Vec<String> = Vec::new();
    let mut note = |name: &str, r: Step| {
        match r {
            Ok(Done::Had) => say(&format!("{name}: already on this PC.")),
            Ok(Done::Installed) => say(&format!("{name}: installed.")),
            Err(e) => {
                say(&format!("{name}: NOT installed. {}", e.replace(['\r', '\n'], " ")));
                failed.push(name.to_string());
            }
        }
        // What this one put on PATH is there for the next (Flutter runs git).
        env::refresh();
    };
    note("Git", s.git().await);
    note("Claude Code", engine("claude").await);
    note("Codex", engine("codex").await);
    if with_vscode {
        note("VS Code", vs_code().await);
    }
    note("Node.js", s.node().await);
    note("Python", s.python().await);
    note("scrcpy", s.scrcpy().await);
    note("Java", s.java().await);
    note("Flutter", s.flutter().await);
    note("Android SDK", s.android().await);
    if failed.is_empty() {
        say("All tools are ready.");
        return 0;
    }
    say(&format!("Not installed: {}. Run this setup again to retry.", failed.join(", ")));
    1
}

/// One line in the setup's window. The setup reads a pipe in the PC's code page, so ASCII only.
fn say(line: &str) {
    use std::io::Write;
    let ascii: String = line.chars().map(|c| if c.is_ascii() { c } else { '?' }).collect();
    let mut out = std::io::stdout();
    let _ = writeln!(out, "{ascii}");
    let _ = out.flush();
}
// ─────────────────────────────────────────────────────────

// ───── The app's own installers ────────────────────────────────────────────────────
/// The 'progress' and 'download' events of Engines ({ text }) and VsCode's ({ phase, pct }) as lines.
#[derive(Default)]
struct Lines(Mutex<String>);

impl Emit for Lines {
    fn emit(&self, event: &str, p: Value) {
        if event != "progress" && event != "download" {
            return;
        }
        let line = match (p["text"].as_str(), p["phase"].as_str(), p["pct"].as_u64()) {
            (Some(t), ..) => t.to_string(),
            (_, Some("downloading"), Some(pct)) => format!("{}%", pct / 10 * 10),
            (_, Some("installing"), _) => "Installing.".into(),
            _ => return,
        };
        let mut last = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if *last != line {
            say(&format!("  {line}"));
            *last = line;
        }
    }
    fn emit_to(&self, _: &str, event: &str, p: Value) {
        self.emit(event, p);
    }
}

fn outcome(r: &Value) -> Step {
    if r["ok"] == json!(true) {
        return Ok(Done::Installed);
    }
    Err(r["error"].as_str().unwrap_or("The install did not finish.").to_string())
}

async fn engine(which: &str) -> Step {
    let found = if which == "claude" { resolve_claude() } else { resolve_codex() };
    if found.is_some() {
        return Ok(Done::Had);
    }
    let e = Engines::new(Arc::new(Lines::default()));
    outcome(&e.call("engines:install", &[json!({ "engine": which })], "").await?)
}

async fn vs_code() -> Step {
    let v = vscode::VsCode::new(Arc::new(Lines::default()), Arc::new(|| Value::Null));
    if v.detect().found {
        return Ok(Done::Had);
    }
    say("  Downloading VS Code.");
    outcome(&v.install_fresh().await)
}
// ─────────────────────────────────────────────────────────

// ───── The other tools ────────────────────────────────────────────────────
struct Setup<'a> {
    http: Http,
    at: Places,
    say: Say<'a>,
}

impl Setup<'_> {
    fn has(&self, names: &[&str]) -> bool {
        self.at.keep && env::on_path(names).is_some()
    }
    fn to_path(&self, dir: &Path) -> Result<(), String> {
        if self.at.keep {
            env::add_to_user_path(dir)?;
        }
        Ok(())
    }
    fn to_var(&self, name: &str, value: &Path) -> Result<(), String> {
        if self.at.keep {
            env::set_if_missing(name, value)?;
        }
        Ok(())
    }

    async fn get(&self, what: &str, url: &str, to: &Path, sum: &Sum) -> Result<(), String> {
        (self.say)(&format!("  Downloading {what}."));
        self.http.file(url, to, sum, self.say).await
    }

    /// A tool that is a zip with one folder in it, unpacked to `dest`. `exe` is its main file in there: when
    /// it is already there (an earlier setup), nothing is downloaded.
    async fn zip(&self, what: &str, url: &str, sum: &Sum, dest: &Path, exe: &str) -> Result<(), String> {
        if dest.join(exe).is_file() {
            return Ok(());
        }
        let t = Temp::new()?;
        let zip = t.0.join("tool.zip");
        self.get(what, url, &zip, sum).await?;
        (self.say)("  Unpacking.");
        unpack(&zip, dest).await?;
        if !dest.join(exe).is_file() {
            return Err(format!("The download has no {exe}."));
        }
        Ok(())
    }

    async fn github_asset(&self, repo: &str, name: &str) -> Result<(String, String, Sum), String> {
        let j = self.http.json(&format!("https://api.github.com/repos/{repo}/releases/latest")).await?;
        lists::asset(&j, name).ok_or(format!("The newest {repo} release has no Windows download with a checksum."))
    }

    async fn git_setup(&self, dir: &Path) -> Result<PathBuf, String> {
        let (name, url, sum) = self.github_asset("git-for-windows/git", r"^Git-[\d.]+-64-bit\.exe$").await?;
        let exe = dir.join(&name);
        self.get(&name, &url, &exe, &sum).await?;
        must_be_signed(&exe, "Johannes Schindelin").await?;
        Ok(exe)
    }

    async fn git(&self) -> Step {
        if self.has(&["git.exe"]) {
            return Ok(Done::Had);
        }
        let t = Temp::new()?;
        let exe = self.git_setup(&t.0).await?;
        (self.say)("  Installing.");
        let dir = self.at.programs.join("Git");
        let mut c = dt_core::proc::command(&exe);
        c.args(["/VERYSILENT", "/NORESTART", "/SUPPRESSMSGBOXES", "/SP-"]).arg(format!("/DIR={}", dir.display()));
        finish(c, "Git's setup").await?;
        if !dir.join("cmd").join("git.exe").is_file() {
            return Err("Git's setup ended without installing it.".into());
        }
        self.to_path(&dir.join("cmd"))?;
        Ok(Done::Installed)
    }

    async fn node(&self) -> Step {
        if self.has(&["node.exe"]) {
            return Ok(Done::Had);
        }
        let v = lists::newest_node(&self.http.json(&format!("{NODE_DIST}/index.json")).await?).ok_or("nodejs.org lists no LTS version.")?;
        let file = format!("node-{v}-win-x64.zip");
        let sums = self.http.text(&format!("{NODE_DIST}/{v}/SHASUMS256.txt")).await?;
        let sum = lists::sum_in(&sums, &file).ok_or("nodejs.org gave no checksum.")?;
        let dir = self.at.programs.join("nodejs");
        self.zip(&format!("Node.js {v}"), &format!("{NODE_DIST}/{v}/{file}"), &sum, &dir, "node.exe").await?;
        self.to_path(&dir)?;
        Ok(Done::Installed)
    }

    async fn python_setup(&self, dir: &Path) -> Result<PathBuf, String> {
        let index = self.http.json(&format!("{PYTHON_FTP}/index-windows.json")).await?;
        let v = lists::python_version(&index, PYTHON_SERIES).ok_or(format!("python.org lists no Python {PYTHON_SERIES}."))?;
        let exe = dir.join(format!("python-{v}-amd64.exe"));
        self.get(&format!("Python {v}"), &format!("{PYTHON_FTP}/{v}/python-{v}-amd64.exe"), &exe, &Sum::Signature).await?;
        must_be_signed(&exe, "Python Software Foundation").await?;
        Ok(exe)
    }

    async fn python(&self) -> Step {
        if self.has(&["python.exe", "py.exe"]) {
            return Ok(Done::Had);
        }
        let t = Temp::new()?;
        let exe = self.python_setup(&t.0).await?;
        (self.say)("  Installing.");
        let mut c = dt_core::proc::command(&exe);
        // The launcher for all users would ask for admin rights.
        c.args(["/quiet", "InstallAllUsers=0", "PrependPath=1", "Include_launcher=0", "InstallLauncherAllUsers=0", "Include_test=0"]);
        finish(c, "Python's setup").await?;
        Ok(Done::Installed)
    }

    async fn scrcpy(&self) -> Step {
        if self.at.keep && dt_proc::mirror::find_scrcpy().is_some() {
            return Ok(Done::Had);
        }
        let (name, url, sum) = self.github_asset("Genymobile/scrcpy", r"^scrcpy-win64-v[\d.]+\.zip$").await?;
        let dir = self.at.programs.join("scrcpy");
        self.zip(&name, &url, &sum, &dir, "scrcpy.exe").await?;
        self.to_path(&dir)?;
        Ok(Done::Installed)
    }

    fn own_java(&self) -> PathBuf {
        self.at.programs.join("Microsoft-JDK-21")
    }

    /// A Java new enough for Android's tools: this setup's own, JAVA_HOME, PATH, or Android Studio's.
    async fn java_home(&self) -> Option<PathBuf> {
        let mut homes = vec![self.own_java()];
        if self.at.keep {
            homes.extend(std::env::var_os("JAVA_HOME").map(PathBuf::from));
            homes.extend(env::on_path(&["java.exe"]).and_then(|j| Some(j.parent()?.parent()?.to_path_buf())));
            homes.extend(std::env::var_os("ProgramFiles").map(|p| PathBuf::from(p).join("Android").join("Android Studio").join("jbr")));
        }
        for home in homes {
            let java = home.join("bin").join("java.exe");
            if !java.is_file() {
                continue;
            }
            let Ok(Ok(o)) = tokio::time::timeout(Duration::from_secs(30), dt_core::proc::command(&java).arg("-version").output()).await else { continue };
            if lists::java_major(&String::from_utf8_lossy(&o.stderr)).is_some_and(|m| m >= JAVA_MIN) {
                return Some(home);
            }
        }
        None
    }

    async fn java(&self) -> Step {
        if self.java_home().await.is_some() {
            return Ok(Done::Had);
        }
        let sums = self.http.text(&format!("{JAVA_ZIP}.sha256sum.txt")).await?;
        let sum = sums.split_whitespace().next().filter(|s| s.len() == 64).map(|s| Sum::Sha256(s.into())).ok_or("Microsoft gave no checksum for Java.")?;
        let dir = self.own_java();
        self.zip("Java (Microsoft OpenJDK 21)", JAVA_ZIP, &sum, &dir, r"bin\java.exe").await?;
        self.to_var("JAVA_HOME", &dir)?;
        Ok(Done::Installed)
    }

    async fn flutter(&self) -> Step {
        let found = env::on_path(&["flutter.bat"]).filter(|_| self.at.keep);
        let had = found.is_some();
        let bat = match found {
            Some(b) => b,
            None => self.flutter_zip().await?,
        };
        // Flutter finds Android Studio's Java by itself, but this setup's only when told.
        if self.own_java().join("bin").join("java.exe").is_file() && self.at.keep {
            let mut c = dt_core::proc::command(&bat);
            c.arg("config").arg(format!("--jdk-dir={}", self.own_java().display())).stdin(std::process::Stdio::null());
            if let Err(e) = finish(c, "flutter config").await {
                (self.say)(&format!("  {e}"));
            }
        }
        Ok(if had { Done::Had } else { Done::Installed })
    }

    async fn flutter_zip(&self) -> Result<PathBuf, String> {
        let dir = &self.at.flutter;
        let bat = dir.join("bin").join("flutter.bat");
        if !bat.is_file() {
            enough_room(dir, FLUTTER_FREE_GB)?;
            let j = self.http.json(FLUTTER_RELEASES).await?;
            let (v, url, sum) = lists::newest_flutter(&j).ok_or("Flutter's release list has no stable version.")?;
            self.zip(&format!("Flutter {v}"), &url, &sum, dir, r"bin\flutter.bat").await?;
        }
        self.to_path(&dir.join("bin"))?;
        Ok(bat)
    }

    async fn android(&self) -> Step {
        if self.at.keep && dt_proc::flutter::sdk_adb().is_some() {
            return Ok(Done::Had);
        }
        let sdk = &self.at.android;
        enough_room(sdk, ANDROID_FREE_GB)?;
        let java = self.java_home().await.ok_or("It needs Java, which is not installed.")?;
        let repo = self.http.text(&format!("{ANDROID_REPO}/repository2-3.xml")).await?;
        let (file, sum) = lists::android_tools(&repo).ok_or("Google's package list has no Windows command-line tools.")?;
        let tools = sdk.join("cmdline-tools").join("latest");
        self.zip("the Android command-line tools", &format!("{ANDROID_REPO}/{file}"), &sum, &tools, r"bin\sdkmanager.bat").await?;
        let flutter = env::on_path(&["flutter.bat"]).filter(|_| self.at.keep).and_then(|b| Some(b.parent()?.parent()?.to_path_buf())).unwrap_or_else(|| self.at.flutter.clone());
        let packages = lists::android_packages(&repo, lists::compile_sdk(&flutter));
        let manager = || {
            let mut c = dt_core::proc::command(tools.join("bin").join("sdkmanager.bat"));
            c.env("JAVA_HOME", &java).arg(format!("--sdk_root={}", sdk.display()));
            c
        };
        (self.say)("  Accepting the Android SDK licences.");
        let mut c = manager();
        c.arg("--licenses");
        answer_yes(c).await?;
        (self.say)(&format!("  Installing {}.", packages.join(", ")));
        let mut c = manager();
        c.args(&packages);
        answer_yes(c).await?;
        if !sdk.join("platform-tools").join("adb.exe").is_file() {
            return Err("Google's installer ended without installing adb.".into());
        }
        self.to_var("ANDROID_HOME", sdk)?;
        self.to_path(&sdk.join("platform-tools"))?;
        Ok(Done::Installed)
    }
}

async fn must_be_signed(exe: &Path, by: &str) -> Result<(), String> {
    if !signed_by(&vscode::installer_signature(exe.to_path_buf()).await, by) {
        return Err(format!("The download is not signed by {by}, so it was not run."));
    }
    Ok(())
}

fn failure(what: &str, o: &std::process::Output) -> String {
    let text = format!("{}\n{}", String::from_utf8_lossy(&o.stdout), String::from_utf8_lossy(&o.stderr));
    let last = text.lines().map(str::trim).rfind(|l| !l.is_empty()).unwrap_or("").to_string();
    format!("{what} failed (exit code {}). {last}", o.status.code().unwrap_or(-1)).trim_end().to_string()
}

async fn finish(mut c: tokio::process::Command, what: &str) -> Result<(), String> {
    c.kill_on_drop(true);
    match tokio::time::timeout(SETUP_WAIT, c.output()).await {
        Ok(Ok(o)) if o.status.success() => Ok(()),
        Ok(Ok(o)) => Err(failure(what, &o)),
        Ok(Err(e)) => Err(format!("{what} could not be started: {e}")),
        Err(_) => Err(format!("{what} did not finish in 20 minutes.")),
    }
}

/// sdkmanager with every licence question answered "y" (the setup's tools page is where the user agreed).
async fn answer_yes(mut c: tokio::process::Command) -> Result<(), String> {
    use std::process::Stdio;
    use tokio::io::AsyncWriteExt;
    c.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    let mut child = c.spawn().map_err(|e| format!("Google's installer could not be started: {e}"))?;
    if let Some(mut i) = child.stdin.take() {
        tokio::spawn(async move {
            let _ = i.write_all("y\r\n".repeat(60).as_bytes()).await;
        });
    }
    match tokio::time::timeout(SETUP_WAIT, child.wait_with_output()).await {
        Ok(Ok(o)) if o.status.success() => Ok(()),
        Ok(Ok(o)) => Err(failure("Google's installer", &o)),
        Ok(Err(e)) => Err(e.to_string()),
        Err(_) => Err("Google's installer did not finish in 20 minutes.".into()),
    }
}

/// `to` need not exist yet: its nearest folder that does is on the same drive.
fn enough_room(to: &Path, gb: u64) -> Result<(), String> {
    let Some(dir) = to.ancestors().find(|d| d.is_dir()) else { return Ok(()) };
    match free_gb(dir) {
        Some(free) if free < gb => Err(format!("It needs {gb} GB free on the drive, and {free} GB is left.")),
        _ => Ok(()),
    }
}

#[cfg(windows)]
fn free_gb(dir: &Path) -> Option<u64> {
    use windows::core::HSTRING;
    let mut free = 0u64;
    unsafe { windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(&HSTRING::from(dir.as_os_str()), Some(&mut free), None, None) }.ok()?;
    Some(free / 1_000_000_000)
}
#[cfg(not(windows))]
fn free_gb(_: &Path) -> Option<u64> {
    None
}
// ─────────────────────────────────────────────────────────

#[cfg(test)]
mod tests;

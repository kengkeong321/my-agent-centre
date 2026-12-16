//! Reads the makers' release lists: the newest stable version, where it is and its checksum.
use crate::fetch::Sum;
use serde_json::{json, Value};
use std::path::Path;

fn re(p: &str) -> regex::Regex {
    regex::Regex::new(p).expect("a fixed pattern")
}

/// "3.14.11" → [3, 14, 11]; None when a part is not a number (a pre-release).
fn numbers(v: &str) -> Option<Vec<u32>> {
    v.split('.').map(|p| p.parse().ok()).collect()
}

/// The asset of a GitHub release whose name matches: (name, url, checksum).
pub fn asset(release: &Value, name: &str) -> Option<(String, String, Sum)> {
    let re = re(name);
    let a = release["assets"].as_array()?.iter().find(|a| a["name"].as_str().is_some_and(|n| re.is_match(n)))?;
    let sha = a["digest"].as_str()?.strip_prefix("sha256:")?;
    Some((a["name"].as_str()?.into(), a["browser_download_url"].as_str()?.into(), Sum::Sha256(sha.into())))
}

pub fn newest_node(index: &Value) -> Option<String> {
    let lts = |r: &&Value| r["lts"].is_string() && r["files"].as_array().is_some_and(|f| f.iter().any(|x| x == "win-x64-zip"));
    index.as_array()?.iter().find(lts)?["version"].as_str().map(String::from)
}

/// The checksum of `file` in a `<sum>  <name>` list.
pub fn sum_in(list: &str, file: &str) -> Option<Sum> {
    list.lines().find_map(|l| {
        let mut w = l.split_whitespace();
        let (sum, name) = (w.next()?, w.next()?);
        (name == file).then(|| Sum::Sha256(sum.into()))
    })
}

pub fn python_version(index: &Value, series: &str) -> Option<String> {
    let id = format!("pythoncore-{series}-64");
    let all = index["versions"].as_array()?.iter().filter(|v| v["id"] == json!(id)).filter_map(|v| v["sort-version"].as_str());
    all.filter_map(|v| Some((numbers(v)?, v))).max().map(|(_, v)| v.to_string())
}

/// `version "21.0.13"` → 21, `version "1.8.0_401"` → 8.
pub fn java_major(text: &str) -> Option<u32> {
    re(r#"version "(?:1\.)?(\d+)"#).captures(text)?[1].parse().ok()
}

pub fn newest_flutter(j: &Value) -> Option<(String, String, Sum)> {
    let hash = &j["current_release"]["stable"];
    let r = j["releases"].as_array()?.iter().find(|r| &r["hash"] == hash && r["channel"] == "stable" && r["dart_sdk_arch"] != "arm64")?;
    let url = format!("{}/{}", j["base_url"].as_str()?, r["archive"].as_str()?);
    Some((r["version"].as_str()?.into(), url, Sum::Sha256(r["sha256"].as_str()?.into())))
}

/// The Android platform this Flutter compiles apps against.
pub fn compile_sdk(flutter: &Path) -> Option<u32> {
    let kt = ["packages", "flutter_tools", "gradle", "src", "main", "kotlin", "FlutterExtension.kt"].iter().fold(flutter.to_path_buf(), |p, x| p.join(x));
    compile_sdk_in(&std::fs::read_to_string(kt).ok()?)
}

pub fn compile_sdk_in(kotlin: &str) -> Option<u32> {
    re(r"compileSdkVersion\s*(?::\s*Int)?\s*=\s*(\d+)").captures(kotlin)?[1].parse().ok()
}

/// The Windows archive of cmdline-tools;latest: (file, checksum).
pub fn android_tools(repo: &str) -> Option<(String, Sum)> {
    let pkg = repo.split("<remotePackage ").find(|p| p.starts_with(r#"path="cmdline-tools;latest""#))?;
    let a = pkg.split("<archive>").skip(1).find(|a| a.contains("<host-os>windows</host-os>"))?;
    let sum = re(r#"<checksum type="sha1">([0-9a-f]{40})<"#).captures(a)?[1].to_string();
    let url = re(r"<url>([\w.-]+\.zip)</url>").captures(a)?[1].to_string();
    Some((url, Sum::Sha1(sum)))
}

/// adb, the platform Flutter compiles against (the newest when that is not known) and the newest build tools.
/// Gradle fetches any other version a project asks for, now that the licences are accepted.
pub fn android_packages(repo: &str, sdk: Option<u32>) -> Vec<String> {
    let paths: Vec<String> = re(r#"<remotePackage path="([^"]+)""#).captures_iter(repo).map(|c| c[1].to_string()).collect();
    let newest = |prefix: &str| paths.iter().filter_map(|p| Some((numbers(p.strip_prefix(prefix)?)?, p))).max().map(|(_, p)| p.clone());
    let wanted = sdk.map(|n| format!("platforms;android-{n}")).filter(|p| paths.contains(p));
    let platform = wanted.or_else(|| newest("platforms;android-"));
    ["platform-tools".to_string()].into_iter().chain(platform).chain(newest("build-tools;")).collect()
}

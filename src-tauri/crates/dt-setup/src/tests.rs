use super::*;
use lists::*;

#[test]
fn release_lists_give_the_newest_stable_download() {
    let gh = json!({ "assets": [
        { "name": "Git-2.56.1.2-arm64.exe", "browser_download_url": "u/arm", "digest": "sha256:aa" },
        { "name": "Git-2.56.1.2-64-bit.exe", "browser_download_url": "u/x64", "digest": "sha256:bb" },
    ] });
    let (name, url, sum) = asset(&gh, r"^Git-[\d.]+-64-bit\.exe$").unwrap();
    assert_eq!((name.as_str(), url.as_str(), sum), ("Git-2.56.1.2-64-bit.exe", "u/x64", Sum::Sha256("bb".into())));
    let bare = json!({ "assets": [{ "name": "Git-1-64-bit.exe", "browser_download_url": "u" }] });
    assert!(asset(&bare, r"^Git-[\d.]+-64-bit\.exe$").is_none(), "no checksum, no download");

    let node = json!([
        { "version": "v27.1.0", "lts": false, "files": ["win-x64-zip"] },
        { "version": "v26.15.0", "lts": "Lithium", "files": ["win-x64-zip"] },
    ]);
    assert_eq!(newest_node(&node).unwrap(), "v26.15.0");
    assert_eq!(sum_in("aa  node.tar.gz\nbb  node.zip\n", "node.zip"), Some(Sum::Sha256("bb".into())));

    let py = json!({ "versions": [
        { "id": "pythoncore-3.14-64", "sort-version": "3.14.9" },
        { "id": "pythoncore-3.14-64", "sort-version": "3.14.11" },
        { "id": "pythoncore-3.14-64", "sort-version": "3.14.12rc1" },
        { "id": "pythoncore-3.15-64", "sort-version": "3.15.3" },
    ] });
    assert_eq!(python_version(&py, "3.14").unwrap(), "3.14.11");

    let fl = json!({ "base_url": "b", "current_release": { "stable": "h" }, "releases": [
        { "hash": "h", "channel": "beta", "version": "3", "archive": "x", "sha256": "s" },
        { "hash": "h", "channel": "stable", "version": "3.50.3", "archive": "stable/f.zip", "sha256": "s" },
    ] });
    assert_eq!(newest_flutter(&fl).unwrap(), ("3.50.3".into(), "b/stable/f.zip".into(), Sum::Sha256("s".into())));
}

#[test]
fn android_takes_flutters_platform_and_skips_previews() {
    let repo = r#"
<remotePackage path="cmdline-tools;latest"><archives>
 <archive><checksum type="sha1">1111111111111111111111111111111111111111</checksum><url>tools-linux.zip</url><host-os>linux</host-os></archive>
 <archive><checksum type="sha1">2222222222222222222222222222222222222222</checksum><url>tools-win.zip</url><host-os>windows</host-os></archive>
</archives></remotePackage>
<remotePackage path="platforms;android-36"/><remotePackage path="platforms;android-37.2"/>
<remotePackage path="platforms;android-38.0-beta1"/><remotePackage path="platforms;android-CANARY"/>
<remotePackage path="build-tools;37.0.0"/><remotePackage path="build-tools;38.0.0-rc1"/><remotePackage path="platform-tools"/>"#;
    assert_eq!(android_tools(repo).unwrap(), ("tools-win.zip".into(), Sum::Sha1("2".repeat(40))));
    assert_eq!(android_packages(repo, Some(36)), ["platform-tools", "platforms;android-36", "build-tools;37.0.0"]);
    assert_eq!(android_packages(repo, None)[1], "platforms;android-37.2");
    assert_eq!(android_packages(repo, Some(99))[1], "platforms;android-37.2");
    assert_eq!(compile_sdk_in("    val compileSdkVersion: Int = 36\n"), Some(36));
}

#[test]
fn java_versions_old_and_new() {
    assert_eq!(java_major("openjdk version \"21.0.13\" 2026-10-20 LTS"), Some(21));
    assert_eq!(java_major("java version \"1.8.0_401\""), Some(8));
    assert_eq!(java_major("not java"), None);
}

#[test]
fn a_user_folder_with_a_space_is_not_plain() {
    assert!(plain(Path::new(r"C:\Users\bob\AppData\Local")));
    assert!(!plain(Path::new(r"C:\Users\Bob Tan\AppData\Local")));
}

#[tokio::test]
async fn a_half_installed_folder_is_never_overwritten() {
    let t = Temp::new().unwrap();
    let dest = t.0.join("nodejs");
    std::fs::create_dir_all(&dest).unwrap();
    std::fs::write(dest.join("mine.txt"), "x").unwrap();
    assert!(unpack(Path::new("no.zip"), &dest).await.unwrap_err().contains("already exists"));
    assert!(dest.join("mine.txt").is_file());
}

/// A server that gives 1000 bytes, or the rest from a Range, and cuts the line after `cut` of them.
async fn cutting_server(cut: usize, ranges: bool) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/f", l.local_addr().unwrap());
    tokio::spawn(async move {
        let all: Vec<u8> = (0..1000u32).map(|i| i as u8).collect();
        let mut n = 0;
        while let Ok((mut s, _)) = l.accept().await {
            let mut b = [0u8; 2048];
            let k = s.read(&mut b).await.unwrap_or(0);
            let head = String::from_utf8_lossy(&b[..k]).to_lowercase();
            let from = head.split("range: bytes=").nth(1).and_then(|r| r.split('-').next()?.parse::<usize>().ok()).filter(|_| ranges).unwrap_or(0);
            let code = if from > 0 { "206 Partial Content" } else { "200 OK" };
            let rest = &all[from..];
            let _ = s.write_all(format!("HTTP/1.1 {code}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", rest.len()).as_bytes()).await;
            n += 1;
            let part = if ranges || n == 1 { &rest[..cut.min(rest.len())] } else { rest };
            let _ = s.write_all(part).await;
        }
    });
    url
}

#[tokio::test]
async fn a_cut_download_goes_on_where_it_stopped() {
    use sha2::Digest;
    let all: Vec<u8> = (0..1000u32).map(|i| i as u8).collect();
    let sum = Sum::Sha256(format!("{:x}", sha2::Sha256::digest(&all)));
    let t = Temp::new().unwrap();
    let to = t.0.join("f");
    for ranges in [true, false] {
        Http::default().file(&cutting_server(400, ranges).await, &to, &sum, &|_| {}).await.unwrap();
        assert_eq!(std::fs::read(&to).unwrap(), all, "ranges: {ranges}");
    }
    let bad = Sum::Sha256("0".repeat(64));
    assert!(Http::default().file(&cutting_server(1000, true).await, &to, &bad, &|_| {}).await.unwrap_err().contains("checksum"));
    assert!(!to.exists());
}

// ───── Real downloads ────────────────────────────────────────────────────
// Into a temp folder, with the registry left alone:
// cargo test -p dt-setup live_ -- --ignored --nocapture --test-threads 1
fn live(dir: &Path) -> Setup<'static> {
    let at = Places { programs: dir.join("Programs"), flutter: dir.join("flutter"), android: dir.join("Sdk"), keep: false };
    Setup { http: Http::default(), at, say: &say }
}

async fn runs(exe: &Path, arg: &str) -> String {
    let o = dt_core::proc::command(exe).arg(arg).output().await.unwrap();
    assert!(o.status.success(), "{}", exe.display());
    format!("{}{}", String::from_utf8_lossy(&o.stdout), String::from_utf8_lossy(&o.stderr)).trim().to_string()
}

#[tokio::test]
#[ignore]
async fn live_git_and_python_setups_download_and_check() {
    let t = Temp::new().unwrap();
    let s = live(&t.0);
    assert!(s.git_setup(&t.0).await.unwrap().is_file());
    assert!(s.python_setup(&t.0).await.unwrap().is_file());
}

#[tokio::test]
#[ignore]
async fn live_zip_tools_and_the_android_sdk_install_and_run() {
    let t = Temp::new().unwrap();
    let s = live(&t.0);
    for r in [s.node().await, s.scrcpy().await, s.java().await, s.flutter().await, s.android().await] {
        assert!(matches!(r, Ok(Done::Installed)), "{:?}", r.err());
    }
    let p = &s.at.programs;
    println!("node {}", runs(&p.join("nodejs").join("node.exe"), "--version").await);
    println!("npm {}", runs(&p.join("nodejs").join("npm.cmd"), "--version").await);
    println!("{}", runs(&p.join("scrcpy").join("scrcpy.exe"), "--version").await);
    println!("{}", runs(&s.own_java().join("bin").join("java.exe"), "-version").await);
    println!("{}", runs(&s.at.android.join("platform-tools").join("adb.exe"), "version").await);
    println!("{}", runs(&s.at.flutter.join("bin").join("flutter.bat"), "--version").await);
    for (name, d) in [("flutter", &s.at.flutter), ("android", &s.at.android), ("programs", p)] {
        println!("{name}: {} MB", size(d) / 1_000_000);
    }
}

fn size(d: &Path) -> u64 {
    std::fs::read_dir(d).into_iter().flatten().flatten().map(|e| if e.path().is_dir() { size(&e.path()) } else { e.metadata().map(|m| m.len()).unwrap_or(0) }).sum()
}
// ─────────────────────────────────────────────────────────

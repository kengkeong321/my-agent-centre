// The page keeps its settings in localStorage under "cas.*" keys (accent, project, sources, gh.*, …).
// Storage belongs to the page's origin: the Electron build's page was file://, the Tauri build's is
// http://tauri.localhost, so nothing carries over by itself. On the first runs of the Tauri build this
// reads the Electron profile's Chromium localStorage (LevelDB under <userData>\Local Storage\leveldb, the
// same %APPDATA%\ClaudeDevTool folder) and seeds the keys the new page does not have yet, before any page
// script runs. Once a page has taken them, <userData>\electron-storage-imported marks it done.
//
// Chromium's format: a key is "_" + origin + "\0" + the item key, a value is the item value; both item key
// and value start with one byte, 1 = Latin-1 text, 0 = UTF-16LE.
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};

const ORIGIN: &[u8] = b"_file://\x00";

pub fn marker(user_dir: &Path) -> PathBuf {
    user_dir.join("electron-storage-imported")
}

fn decode(b: &[u8]) -> Option<String> {
    let (tag, rest) = b.split_first()?;
    match tag {
        1 => Some(rest.iter().map(|&c| c as char).collect()),
        0 => {
            let units: Vec<u16> = rest.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
            String::from_utf16(&units).ok()
        }
        _ => None,
    }
}

/// The Electron page's cas.* items, or None when there is nothing to import.
pub fn read(user_dir: &Path) -> Option<Map<String, Value>> {
    if marker(user_dir).exists() {
        return None;
    }
    let src = user_dir.join("Local Storage").join("leveldb");
    if !src.is_dir() {
        return None;
    }
    // Work on a copy: the database is never opened in place (and the Electron app may still hold it).
    let tmp = std::env::temp_dir().join(format!("cdt-legacy-ls-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).ok()?;
    for e in std::fs::read_dir(&src).ok()?.flatten() {
        if e.file_name() != "LOCK" {
            let _ = std::fs::copy(e.path(), tmp.join(e.file_name()));
        }
    }
    let out = (|| {
        let mut opt = rusty_leveldb::Options::default();
        opt.create_if_missing = false;
        let mut db = rusty_leveldb::DB::open(&tmp, opt).ok()?;
        let mut it = db.new_iter().ok()?;
        let mut items = Map::new();
        use rusty_leveldb::LdbIterator;
        while let Some((k, v)) = it.next() {
            let Some(rest) = k.strip_prefix(ORIGIN) else { continue };
            let (Some(key), Some(val)) = (decode(rest), decode(&v)) else { continue };
            if key.starts_with("cas.") {
                items.insert(key, Value::String(val));
            }
        }
        Some(items)
    })();
    let _ = std::fs::remove_dir_all(&tmp);
    out.filter(|m| !m.is_empty())
}

/// An initialization script that copies the items into this origin's localStorage, keeping any key the
/// page already has, once.
pub fn init_script(items: &Map<String, Value>) -> String {
    format!(
        r#"(function () {{
  try {{
    if (location.hostname !== 'tauri.localhost' || localStorage.getItem('__cdtElectronImported')) return;
    const items = {};
    for (const k of Object.keys(items)) if (localStorage.getItem(k) === null) localStorage.setItem(k, items[k]);
    localStorage.setItem('__cdtElectronImported', '1');
  }} catch (_) {{ /* storage unavailable: the page starts with defaults */ }}
}})();"#,
        Value::Object(items.clone())
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn decodes_both_encodings() {
        assert_eq!(decode(b"\x01cas.accent").as_deref(), Some("cas.accent"));
        assert_eq!(decode(&[0, b'h', 0, b'i', 0]).as_deref(), Some("hi"));
        assert_eq!(decode(b"").as_deref(), None);
    }
}

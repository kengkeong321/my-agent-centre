// The main windows that were open, saved continuously to user_dir/windows-state.json so the next launch
// reopens each one on its folder and chat, where it was. Pure data and file I/O; windows.rs owns when to
// save and how to reopen. Positions and sizes are physical pixels: logical ones divided by each window's
// own scale factor land on the wrong monitor when the monitors' scales differ.
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

pub const FILE: &str = "windows-state.json";
const VERSION: u32 = 1;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Entry {
    /// "main" (the window with no ?project, which owns a folder filter) or "folder".
    pub kind: String,
    /// The window's folder filter; None = "All projects".
    pub project: Option<String>,
    /// The selected session's key (source|sessionId).
    pub session: Option<String>,
    /// The folder the selected session ran in.
    pub session_folder: Option<String>,
    /// The folder of the New session screen, when that screen was showing.
    pub new_in: Option<String>,
    /// Physical outer position and inner size (the restored-down size when maximized).
    pub x: Option<i32>,
    pub y: Option<i32>,
    pub width: u32,
    pub height: u32,
    pub maximized: bool,
}

#[derive(Serialize, Deserialize)]
struct File {
    v: u32,
    windows: Vec<Entry>,
}

pub fn path(user_dir: &Path) -> PathBuf {
    user_dir.join(FILE)
}

/// The saved windows; empty when the file is missing, unreadable, of another version, or lists none.
pub fn parse(text: &str) -> Vec<Entry> {
    match serde_json::from_str::<File>(text) {
        Ok(f) if f.v == VERSION => f.windows.into_iter().filter(|e| e.kind == "main" || e.kind == "folder").collect(),
        _ => vec![],
    }
}

pub fn read(user_dir: &Path) -> Vec<Entry> {
    std::fs::read_to_string(path(user_dir)).map(|s| parse(&s)).unwrap_or_default()
}

pub fn to_json(windows: &[Entry]) -> String {
    serde_json::to_string_pretty(&File { v: VERSION, windows: windows.to_vec() }).unwrap_or_default()
}

/// Written to a temporary file and renamed over the old one, so a crash mid-write never leaves half a file.
/// An empty list is never written: the next launch would forget every window.
pub fn write(user_dir: &Path, windows: &[Entry]) -> std::io::Result<()> {
    if windows.is_empty() {
        return Ok(());
    }
    let p = path(user_dir);
    let tmp = p.with_extension("json.tmp");
    std::fs::write(&tmp, to_json(windows))?;
    std::fs::rename(&tmp, &p)
}

/// A rectangle (x, y, width, height), physical pixels.
pub type Rect = (i32, i32, u32, u32);

/// Whether the saved window overlaps one of the monitors' work areas (a monitor since detached: no).
pub fn on_a_monitor(r: Rect, work_areas: &[Rect]) -> bool {
    let (x, y, w, h) = (r.0 as i64, r.1 as i64, r.2 as i64, r.3 as i64);
    work_areas.iter().any(|a| {
        let (ax, ay, aw, ah) = (a.0 as i64, a.1 as i64, a.2 as i64, a.3 as i64);
        x < ax + aw && x + w > ax && y < ay + ah && y + h > ay
    })
}

/// The main windows saved (labels): the open ones the user has not closed. None while quitting, so windows
/// closing on the way out never shrink the set.
pub fn kept(open: &[String], closed: &HashSet<String>, quitting: bool) -> Option<Vec<String>> {
    (!quitting).then(|| open.iter().filter(|l| !closed.contains(*l)).cloned().collect())
}

/// Whether a main window the user closes leaves the saved set: only while another one stays open. The last
/// one closing quits the app, so it stays saved and reopens next launch.
pub fn forget_on_close(label: &str, open: &[String], closed: &HashSet<String>, quitting: bool) -> bool {
    !quitting && open.iter().any(|l| l != label && !closed.contains(l))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn labels(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn closing_one_of_several_windows_forgets_it_but_the_last_one_stays() {
        let none = HashSet::new();
        let open = labels(&["main", "main-2"]);
        assert!(forget_on_close("main-2", &open, &none, false));
        assert!(forget_on_close("main", &open, &none, false)); // the primary too, when another stays
        let closed: HashSet<String> = ["main-2".to_string()].into();
        assert!(!forget_on_close("main", &open, &closed, false)); // main-2 already went: main is the last
        assert!(!forget_on_close("main", &labels(&["main"]), &none, false));
        assert_eq!(kept(&open, &closed, false), Some(labels(&["main"])));
    }

    #[test]
    fn quitting_keeps_every_window() {
        let none = HashSet::new();
        let open = labels(&["main", "main-2", "main-3"]);
        assert!(!forget_on_close("main-2", &open, &none, true));
        assert_eq!(kept(&open, &none, true), None); // nothing is written while the windows close
        assert_eq!(kept(&open, &none, false), Some(open.clone()));
    }

    fn entry(kind: &str, project: Option<&str>) -> Entry {
        Entry { kind: kind.into(), project: project.map(str::to_string), width: 1440, height: 900, ..Default::default() }
    }

    #[test]
    fn round_trips() {
        let mut a = entry("main", None);
        a.session = Some("sdk|abc".into());
        a.session_folder = Some("C:\\work\\repo".into());
        a.x = Some(1920);
        a.y = Some(0);
        a.maximized = true;
        let mut b = entry("folder", Some("C:\\work\\other"));
        b.new_in = Some("C:\\work\\other".into());
        let list = vec![a, b];
        assert_eq!(parse(&to_json(&list)), list);
        assert!(to_json(&list).contains("\"sessionFolder\""));
        assert!(to_json(&list).contains("\"newIn\""));
    }

    #[test]
    fn bad_or_missing_files_restore_nothing() {
        assert!(parse("").is_empty());
        assert!(parse("{not json").is_empty());
        assert!(parse(r#"{"v":99,"windows":[{"kind":"main","width":1,"height":1}]}"#).is_empty());
        assert!(parse(r#"{"v":1,"windows":[{"kind":"agents","width":1,"height":1}]}"#).is_empty());
        let dir = std::env::temp_dir().join(format!("cdt-ws-missing-{}", std::process::id()));
        assert!(read(&dir).is_empty());
    }

    #[test]
    fn writes_atomically_and_never_empties_the_file() {
        let dir = std::env::temp_dir().join(format!("cdt-ws-write-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let list = vec![entry("main", Some("C:\\a")), entry("folder", Some("C:\\b"))];
        write(&dir, &list).unwrap();
        write(&dir, &[]).unwrap(); // ignored
        assert_eq!(read(&dir), list);
        assert!(!dir.join("windows-state.json.tmp").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_window_on_a_detached_monitor_is_off_screen() {
        let screens = [(0, 0, 1920, 1040), (1920, 0, 1920, 1040)];
        assert!(on_a_monitor((2000, 10, 1440, 900), &screens));
        assert!(on_a_monitor((-7, -7, 1440, 900), &screens));
        assert!(!on_a_monitor((4000, 10, 1440, 900), &screens[..1]));
        assert!(!on_a_monitor((2000, 10, 1440, 900), &screens[..1]));
    }
}

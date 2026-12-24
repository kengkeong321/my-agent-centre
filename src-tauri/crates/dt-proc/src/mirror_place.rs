//! Where each phone's mirror window was left, its size, and whether it was pinned: `mirror.json` in the app's
//! folder, by device id. The control strip (mirror_bar) reads it when the window shows and writes it on a change.
use crate::mirror_bar::Rect;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// (x, y): the window's top-left corner, invisible border included. (w, h): its picture area. Physical pixels.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Place {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
    pub pinned: bool,
}

/// One strip thread per device, all writing the same file.
static FILE: Mutex<()> = Mutex::new(());

pub fn file() -> PathBuf {
    dt_core::dirs::user_dir().join("mirror.json")
}

fn read(file: &Path) -> Map<String, Value> {
    std::fs::read(file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

pub fn load(file: &Path, device: &str) -> Option<Place> {
    let _one = FILE.lock().unwrap_or_else(|e| e.into_inner());
    let place: Place = serde_json::from_value(read(file).remove(device)?).ok()?;
    (place.w > 0 && place.h > 0).then_some(place)
}

pub fn save(file: &Path, device: &str, place: Place) -> std::io::Result<()> {
    let _one = FILE.lock().unwrap_or_else(|e| e.into_inner());
    let mut all = read(file);
    all.insert(device.to_string(), serde_json::to_value(place)?);
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = file.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(&all)?)?;
    std::fs::rename(&tmp, file)
}

/// The picture's size on reopening: the saved one, in the shape the phone has now. When the phone was turned since,
/// the long side is kept, and the result is made to fit `room` (the monitor's free area).
pub fn fit(saved: (i32, i32), now: (i32, i32), room: (i32, i32)) -> (i32, i32) {
    let (nw, nh) = (now.0.max(1) as f64, now.1.max(1) as f64);
    let turned = (saved.0 > saved.1) != (now.0 > now.1);
    let mut k = saved.0.max(saved.1) as f64 / nw.max(nh);
    if turned {
        k = k.min(room.0.max(1) as f64 / nw).min(room.1.max(1) as f64 / nh);
    }
    ((nw * k).round() as i32, (nh * k).round() as i32)
}

/// Enough of the title bar (the window's top `bar` pixels) is on one of the monitors' free areas to grab it.
pub fn reachable(window: Rect, bar: i32, works: &[Rect]) -> bool {
    works.iter().any(|m| {
        let across = window.right.min(m.right) - window.left.max(m.left);
        let down = (window.top + bar).min(m.bottom) - window.top.max(m.top);
        across >= bar * 2 && down >= bar / 2
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const P: Place = Place { x: -900, y: 40, w: 400, h: 860, pinned: true };

    #[test]
    fn each_device_keeps_its_own() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("new").join("mirror.json");
        assert_eq!(load(&f, "a"), None);
        save(&f, "a", P).unwrap();
        save(&f, "192.168.0.5:5555", Place { x: 7, pinned: false, ..P }).unwrap();
        save(&f, "a", Place { y: 41, ..P }).unwrap();
        assert_eq!(load(&f, "a"), Some(Place { y: 41, ..P }));
        assert_eq!(load(&f, "192.168.0.5:5555").unwrap().x, 7);
        assert_eq!(load(&f, "b"), None);
    }

    #[test]
    fn a_broken_file_counts_as_empty() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("mirror.json");
        std::fs::write(&f, "{ nope").unwrap();
        assert_eq!(load(&f, "a"), None);
        save(&f, "a", P).unwrap();
        assert_eq!(load(&f, "a"), Some(P));
        std::fs::write(&f, r#"{"a":{"x":1}}"#).unwrap();
        assert_eq!(load(&f, "a"), None);
    }

    #[test]
    fn keeps_the_size_and_the_phones_shape() {
        assert_eq!(fit((400, 860), (400, 860), (1920, 1032)), (400, 860));
        assert_eq!(fit((200, 430), (400, 860), (1920, 1032)), (200, 430));
        // Left turned sideways, back upright: the long side, cut to the screen.
        assert_eq!(fit((800, 400), (300, 600), (1920, 1032)), (400, 800));
        assert_eq!(fit((1800, 900), (300, 600), (1920, 1000)), (500, 1000));
    }

    #[test]
    fn a_title_bar_off_every_screen_is_not_reachable() {
        let main = Rect { left: 0, top: 0, right: 1920, bottom: 1032 };
        let left = Rect { left: -1920, top: 0, right: 0, bottom: 1080 };
        let at = |x: i32, y: i32| Rect { left: x, top: y, right: x + 400, bottom: y + 860 };
        assert!(reachable(at(100, 100), 30, &[main]));
        assert!(!reachable(at(-900, 40), 30, &[main]));
        assert!(reachable(at(-900, 40), 30, &[main, left]));
        assert!(!reachable(at(100, 1030), 30, &[main]));
        assert!(!reachable(at(1900, 100), 30, &[main]));
    }
}
